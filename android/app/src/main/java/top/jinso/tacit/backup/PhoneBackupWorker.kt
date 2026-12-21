package top.jinso.tacit.backup

import android.content.Context
import android.os.SystemClock
import androidx.work.*
import java.io.OutputStream
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioPolicy
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.PhoneImportResult
import top.jinso.tacit.data.readPhoneArchive
import top.jinso.tacit.data.writePhoneArchive

internal class PhoneProfile(
    val account: CloudAccount, val key: String, val scope: PhoneScope,
    val last: Long = 0, val clips: Int = 0, val issue: CloudIssue? = null,
) {
    fun scoped(next: PhoneScope) = PhoneProfile(account, key, next, last, clips)
    fun json(): JSONObject = JSONObject().put("account", account.localJson()).put("key", key)
        .put("audio", scope.audio).put("private", scope.privateText).put("last", last)
        .put("clips", clips).put("issue", issue?.name)
    companion object {
        fun from(data: JSONObject) = PhoneProfile(CloudAccount.fromLocal(data.getJSONObject("account")),
            data.getString("key"), PhoneScope(data.getBoolean("private"), data.getBoolean("audio")),
            data.getLong("last"), data.getInt("clips"), data.optString("issue").takeIf { it.isNotBlank() }?.let(CloudIssue::valueOf))
    }
}

internal fun Exception.cloudIssue() = when (this) {
    is CloudFailure -> issue
    is PhoneArchiveChanged -> CloudIssue.CHANGED
    else -> CloudIssue.LOCAL
}

// The same serialization boundary is used by foreground actions and WorkManager.
// Never wait for the network while holding a recorder lock or a database cursor.
internal class PhoneBackupService(private val app: TacitApp) {
    private val vault get() = app.vault
    fun profile() = vault.backupProfile()?.let(PhoneProfile::from)

    private suspend fun <T> exclusive(block: (() -> Unit) -> T): T = withContext(Dispatchers.IO) {
        if (!mutex.tryLock()) throw CloudFailure(CloudIssue.BUSY)
        try {
            val context = currentCoroutineContext()
            block { context.ensureActive() }
        } finally { mutex.unlock() }
    }

    suspend fun stop() = exclusive {
        vault.saveBackupProfile(null)
        PhoneBackupWorker.stop(app)
    }

    suspend fun backUp(request: PhoneProfile? = null): PhonePoint? = exclusive { active ->
        val old = profile()
        val p = request ?: old ?: return@exclusive null
        cloudCheck(old == null || old.key == p.key, CloudIssue.CHANGED)
        val store = HttpPhoneStorage(p.account)
        // Persist opt-outs immediately. A failed upload must never expand tomorrow's scope.
        val fallback = old?.let { it.scoped(it.scope.intersect(p.scope)) }
        if (fallback != null && fallback.scope != old.scope) vault.saveBackupProfile(fallback.json())
        try {
            val backup = PhoneBackup(store, p.key, active)
            val point = backup.use {
                val epoch = vault.backupEpoch()
                val snapshot = vault.phoneExportSnapshot()
                val check = {
                    active()
                    vault.verifyPhoneExport(snapshot)
                    cloudCheck(vault.backupEpoch() == epoch, CloudIssue.CHANGED)
                }
                try {
                    it.save(p.scope, epoch, archive = { out ->
                        writePhoneArchive({ out }, {}, app.prefs.device, p.scope.privateText, ZoneId.systemDefault(),
                            Instant.now(), { byDay -> vault.phoneExportRows(snapshot, byDay) }, active,
                            { vault.verifyPhoneExport(snapshot) })
                    }, recordings = { recordings() }, verify = check).also { check() }
                } finally {
                    val latest = vault.backupEpoch()
                    if (epoch != latest) it.revokeStale(latest)
                }
            }
            vault.saveBackupProfile(PhoneProfile(p.account, p.key, p.scope, point.time, point.clips).json())
            PhoneBackupWorker.schedule(app)
            point
        } catch (e: CancellationException) { throw e }
        catch (error: Exception) {
            if (fallback != null) vault.saveBackupProfile(PhoneProfile(fallback.account, fallback.key, fallback.scope,
                fallback.last, fallback.clips, error.cloudIssue()).json())
            throw error
        }
    }

    private fun recordings(): List<PhoneClip> {
        val audio = AudioRuntime.get(app)
        audio.requireInitialized()
        return synchronized(audio.lock) {
            if (audio.segmentDelete.pending() != null || vault.pendingActivityAudio().isNotEmpty()) throw PhoneArchiveChanged()
            val now = System.currentTimeMillis()
            val days = audio.retentionDays()
            audio.store.clips().mapNotNull { clip ->
                val id = clip.audioClipId()
                val start = clip.getLong("start")
                val samples = clip.getInt("samples")
                if (!audio.store.exists(id) || AudioPolicy.expired(start, now, days)) return@mapNotNull null
                PhoneClip(start) {
                    synchronized(audio.lock) {
                        if (AudioPolicy.expired(start, System.currentTimeMillis(), audio.retentionDays()) ||
                            audio.segmentDelete.pending() != null || !audio.store.exists(id)) throw PhoneArchiveChanged()
                        audio.store.backupPcm(id, samples)
                    }
                }
            }
        }
    }

    suspend fun list(account: CloudAccount, secret: String) = exclusive { active ->
        PhoneBackup(HttpPhoneStorage(account), secret, active).use { it.points() }
    }

    suspend fun restore(account: CloudAccount, key: String, point: PhonePoint): PhoneImportResult = exclusive { active ->
        PhoneBackup(HttpPhoneStorage(account), key, active).use { backup ->
            backup.restoreText(app.cacheDir, point, vault::backupEpoch) { input ->
                readPhoneArchive({ input }, app.cacheDir, active, publish = { insert ->
                    // A large archive may take minutes to verify. Check again just before the
                    // transaction, keeping the remote request outside the vault lock.
                    val before = vault.backupEpoch()
                    backup.checkPoint(point) { before }
                    vault.restoreCloudRecords {
                        cloudCheck(before == vault.backupEpoch(), CloudIssue.CHANGED)
                        insert()
                    }
                }, insert = vault::restorePhoneRecord)
            }
        }
    }

    suspend fun audioZip(account: CloudAccount, key: String, point: PhonePoint, open: () -> OutputStream) = exclusive { active ->
        PhoneBackup(HttpPhoneStorage(account), key, active).use { backup ->
            backup.exportAudio(app.cacheDir, point, vault::backupEpoch, open)
        }
    }

    private companion object { val mutex = Mutex() }
}

class PhoneBackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = try {
        PhoneBackupService(applicationContext as TacitApp).backUp()
        Result.success()
    } catch (e: CancellationException) { throw e }
    catch (error: Exception) {
        if (error.cloudIssue() in setOf(CloudIssue.OFFLINE, CloudIssue.BUSY, CloudIssue.CHANGED, CloudIssue.LOCAL))
            Result.retry() else Result.failure()
    }

    companion object {
        private const val DAILY = "phone-backup-daily"
        private const val DELETED = "phone-backup-deletions"
        private val last = AtomicLong(-60_000)
        private fun connected() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        fun schedule(context: Context) {
            val job = PeriodicWorkRequestBuilder<PhoneBackupWorker>(1, TimeUnit.DAYS)
                .setInitialDelay(1, TimeUnit.DAYS).setConstraints(connected()).build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(DAILY, ExistingPeriodicWorkPolicy.KEEP, job)
        }

        fun afterDeletion(context: Context) {
            val prior = last.get()
            val now = SystemClock.elapsedRealtime()
            // One deletion can add many tombstones in a single transaction.
            if (now - prior < 5000 || !last.compareAndSet(prior, now)) return
            runCatching {
                val job = OneTimeWorkRequestBuilder<PhoneBackupWorker>().setInitialDelay(6, TimeUnit.SECONDS)
                    .setConstraints(connected()).build()
                WorkManager.getInstance(context).enqueueUniqueWork(DELETED, ExistingWorkPolicy.KEEP, job)
            }
        }

        fun stop(context: Context) {
            WorkManager.getInstance(context).apply { cancelUniqueWork(DAILY); cancelUniqueWork(DELETED) }
        }
    }
}
