package top.jinso.tacit.backup

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.sync.MacUnavailable

// The paired computer accepts one writer per phone. Acquire *before*
// reading the plan so a waiting attempt observes revocations and changes.
internal object DriveUploads {
    private val writer = Mutex()
    suspend fun <T> daily(action: suspend () -> T) = writer.withLock { action() }
    suspend fun <T> archive(action: suspend () -> T) = writer.withLock { action() }
}

internal suspend fun DrivePlan.transfer(
    active: () -> Unit, connect: suspend (DriveTarget) -> DriveTransfer,
    write: (String, PhoneDocumentSink, () -> Unit) -> Unit,
): DrivePlan = if (!enabled) this else try {
    active()
    val last = connect(target).upload(active) { sink -> write(key, sink, active) }
    copy(state = DriveState.WRITTEN, last = last)
} catch (e: CancellationException) { throw e }
catch (_: MacUnavailable) { copy(state = DriveState.WAITING) }
catch (e: Exception) { failed(e) }

internal class DriveBackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            // A manual update and the hourly check can overlap. Re-read the
            // durable schedule after the other writer has released this lane.
            DriveUploads.daily {
                val app = applicationContext as TacitApp
                val vault = app.vault
                runCatching { DriveArchiveWorker.ifDue(app, vault) }
                val now = System.currentTimeMillis()
                val plan = vault.drivePlan()?.takeIf { it.due(now) } ?: return@daily
                val attempt = plan.requested(now)
                val generation = vault.replaceDrivePlan(plan, attempt) ?: return@daily
                val context = currentCoroutineContext()
                val active = {
                    context.ensureActive()
                    if (vault.driveChanges.value != generation) throw DriveFailure(DriveState.RECONFIRM)
                }
                running.value = plan.target
                try {
                    val result = attempt.transfer(active, app.sync::driveTransfer, PhoneBackupService(app)::writeDocument)
                    context.ensureActive()
                    vault.replaceDrivePlan(attempt, result.copy(attempted = System.currentTimeMillis()))
                } finally { running.value = null }
            }
            Result.success()
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { Result.retry() } // The vault itself was unavailable.
    }

    companion object {
        private const val PERIODIC = "phone-drive-periodic"
        private const val UPDATE = "phone-drive-update"
        val running = MutableStateFlow<DriveTarget?>(null)

        fun schedule(context: Context) {
            val job = PeriodicWorkRequestBuilder<DriveBackupWorker>(1, TimeUnit.HOURS)
                .setInitialDelay(1, TimeUnit.HOURS)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, job)
        }

        // A fresh direct connection may be on a LAN without internet access.
        fun afterDirect(context: Context, vault: Vault) {
            if (vault.drivePlan()?.due(System.currentTimeMillis()) == true) enqueue(context)
            runCatching { DriveArchiveWorker.ifDue(context, vault) }
        }

        private fun enqueue(context: Context, policy: ExistingWorkPolicy = ExistingWorkPolicy.KEEP) {
            WorkManager.getInstance(context).enqueueUniqueWork(UPDATE, policy,
                OneTimeWorkRequestBuilder<DriveBackupWorker>().build())
        }

        // Only a confirmed action from settings may start or replace a plan.
        // The worker always reads it from the vault, never from work data.
        suspend fun change(app: TacitApp, previous: DrivePlan?, next: DrivePlan?) = withContext(Dispatchers.IO) {
            checkNotNull(app.vault.replaceDrivePlan(previous, next))
            if (next == null) {
                WorkManager.getInstance(app).apply {
                    cancelUniqueWork(UPDATE)
                    cancelUniqueWork(PERIODIC)
                }
                DriveArchiveWorker.cancel(app)
            } else {
                schedule(app)
                // The prior run may have published its result but not yet
                // exited WorkManager. An explicit update must survive that gap.
                enqueue(app, ExistingWorkPolicy.APPEND_OR_REPLACE)
            }
            Unit
        }
    }
}
