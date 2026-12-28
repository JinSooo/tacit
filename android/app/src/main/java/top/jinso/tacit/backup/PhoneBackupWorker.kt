package top.jinso.tacit.backup

import android.content.Context
import android.os.SystemClock
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import androidx.work.*
import java.io.OutputStream
import java.time.Instant
import java.time.ZoneId
import java.time.YearMonth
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
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.data.InvalidPhoneArchive
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.PhoneImportResult
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.readCloudPhoneArchive
import top.jinso.tacit.data.writePhoneArchive

internal class PhoneProfile(
    val account: CloudAccount, val key: String, val scope: PhoneScope = PhoneScope.All,
    val last: Long = 0, val clips: Int = 0, val issue: CloudIssue? = null,
    private val month: String = "", private val uploaded: Long = 0,
) {
    fun withoutRestorePoint() = PhoneProfile(account, key, scope, issue = issue, month = month, uploaded = uploaded)

    fun uploadedThisMonth() = if (month == YearMonth.now().toString()) uploaded else 0L

    fun updated(bytes: Long, point: PhonePoint? = null, failure: CloudIssue? = null) =
        PhoneProfile(account, key, point?.scope ?: scope, point?.time ?: last, point?.clips ?: clips,
            failure, YearMonth.now().toString(), uploadedThisMonth() + bytes)

    fun json(): JSONObject = JSONObject().put("account", account.localJson()).put("key", key)
        .put("audio", scope.audio).put("private", scope.privateText).put("last", last)
        .put("clips", clips).put("month", month).put("uploaded", uploaded)
        // Older apps parse "issue" with valueOf. Keep the saved profile readable on downgrade.
        .put("issue", if (issue == CloudIssue.AUDIO_CLEANUP) CloudIssue.CHANGED.name else issue?.name)
        .apply { if (issue == CloudIssue.AUDIO_CLEANUP) put("audioCleanup", true) }
    companion object {
        private fun savedIssue(data: JSONObject): CloudIssue? {
            val issue = data.optString("issue").takeIf { it.isNotBlank() }?.let(CloudIssue::valueOf)
            return if (issue == CloudIssue.CHANGED && data.optBoolean("audioCleanup")) CloudIssue.AUDIO_CLEANUP else issue
        }
        fun from(data: JSONObject) = PhoneProfile(CloudAccount.fromLocal(data.getJSONObject("account")),
            data.getString("key"), PhoneScope(data.getBoolean("private"), data.getBoolean("audio")),
            data.getLong("last"), data.getInt("clips"), savedIssue(data),
            data.optString("month"), data.optLong("uploaded"))
    }
}

internal fun Exception.cloudIssue() = when (this) {
    is CloudFailure -> issue
    is PhoneArchiveChanged -> CloudIssue.CHANGED
    is InvalidPhoneArchive -> CloudIssue.INVALID
    else -> CloudIssue.LOCAL
}

/** A kept file may still contain the end of a deleted sentence. Check the whole
 * selection under the audio lock, including after the last PCM read. */
internal class PhoneRecordings(
    private val lock: Any, private val store: EncryptedAudioStore,
    private val retentionDays: () -> Int, private val checkPending: () -> Unit,
) {
    private val revision: Long
    private var earliest: Long? = null
    val clips: List<PhoneClip>

    init {
        synchronized(lock) {
            revision = store.audioDeleteRevision
            verifyLocked()
            val now = System.currentTimeMillis()
            val days = retentionDays()
            clips = store.clips().mapNotNull { clip ->
                val id = clip.audioClipId()
                val start = clip.getLong("start")
                val samples = clip.getInt("samples")
                if (!store.exists(id) || AudioPolicy.expired(start, now, days)) return@mapNotNull null
                earliest = minOf(earliest ?: start, start)
                PhoneClip(start) {
                    synchronized(lock) {
                        verifyLocked()
                        if (AudioPolicy.expired(start, System.currentTimeMillis(), retentionDays()) ||
                            !store.exists(id)) throw PhoneArchiveChanged()
                        store.backupPcm(id, samples)
                    }
                }
            }
        }
    }

    fun verify() = synchronized(lock) { verifyLocked() }

    fun commit(write: () -> Unit) = synchronized(lock) {
        verifyLocked()
        write()
    }

    private fun verifyLocked() {
        checkPending()
        cloudCheck(!store.conversationDeletePending, CloudIssue.AUDIO_CLEANUP)
        cloudCheck(store.audioDeleteRevision == revision, CloudIssue.CHANGED)
        earliest?.let { cloudCheck(!AudioPolicy.expired(it, System.currentTimeMillis(), retentionDays()), CloudIssue.CHANGED) }
    }
}

// The same serialization boundary is used by foreground actions and WorkManager.
// Never wait for the network while holding a recorder lock or a database cursor.
internal class PhoneBackupService(
    private val app: TacitApp,
    private val storage: (CloudAccount) -> PhoneStorage = { HttpPhoneStorage(it) },
) {
    private val vault get() = app.vault
    fun profile() = vault.backupProfile()?.let(PhoneProfile::from)

    private fun client(account: CloudAccount?, key: String, active: () -> Unit, onEmptyCatalog: () -> Unit = {}) =
        PhoneBackup(account?.let(storage), key, active, onEmptyCatalog, vault.backupJournal, vault::backupEpoch)

    private suspend fun <T> exclusive(block: (() -> Unit) -> T): T = withContext(Dispatchers.IO) {
        if (!mutex.tryLock()) throw CloudFailure(CloudIssue.BUSY)
        try {
            val context = currentCoroutineContext()
            block { context.ensureActive() }
        } finally { mutex.unlock() }
    }

    suspend fun stop() = exclusive {
        profile()?.let { p -> PhoneBackup(null, p.key).use { journal(it).delete() } }
        vault.saveBackupProfile(null)
        PhoneBackupWorker.stop(app)
    }

    suspend fun backUp(request: PhoneProfile? = null): PhonePoint? = exclusive { active ->
        val old = profile()
        val p = request ?: old ?: return@exclusive null
        cloudCheck(old == null || old.key == p.key, CloudIssue.CHANGED)
        var saved = old ?: p
        val backup = client(p.account, p.key, active, onEmptyCatalog = {
            if (old != null && saved.last != 0L) {
                // A revocation is durable before the replacement upload, which can fail or be cancelled.
                saved = saved.withoutRestorePoint()
                vault.saveBackupProfile(saved.json())
            }
        })
        try {
            val point = backup.use {
                val epoch = vault.backupEpoch()
                val snapshot = vault.phoneExportSnapshot(cloud = true)
                val audio by lazy { recordings() }
                val check = {
                    active()
                    vault.verifyPhoneExport(snapshot)
                    cloudCheck(vault.backupEpoch() == epoch, CloudIssue.CHANGED)
                }
                var published = false
                try {
                    it.save(p.scope, epoch, archive = archive(snapshot, p.scope, active),
                        recordings = { audio.clips }, verify = check, verifyAudio = {
                            audio.verify()
                            // A request may have been received during the remote block lookup,
                            // even before a single local sample has changed.
                            vault.verifyPhoneExport(snapshot)
                        },
                        cleanupJournal = cleanupJournal(backup),
                        commit = { created, receipt ->
                            published = true
                            val profile = saved.updated(backup.uploaded, created).json()
                            val complete = {
                                active()
                                vault.completePhoneBackup(epoch, snapshot, profile, receipt)
                            }
                            if (p.scope.audio) audio.commit(complete) else complete()
                        })
                } catch (failure: Exception) {
                    val latest = vault.backupEpoch()
                    if (published || epoch != latest) it.revokeStale(latest)
                    throw failure
                }
            }
            PhoneBackupWorker.schedule(app)
            point
        } catch (e: CancellationException) { throw e }
        catch (error: Exception) {
            if (old != null) vault.saveBackupProfile(saved.updated(backup.uploaded, failure = error.cloudIssue()).json())
            throw error
        }
    }

    private fun archive(snapshot: Vault.ExportSnapshot, scope: PhoneScope,
                        active: () -> Unit): (OutputStream) -> Unit = { out ->
        // Let prepareCatalog revoke an older generation before checking the local queue.
        cloudCheck(!vault.hasPendingRemoteAudio(), CloudIssue.AUDIO_CLEANUP)
        writePhoneArchive({ out }, {}, app.prefs.device, scope.privateText, ZoneId.systemDefault(),
            Instant.now(), { byDay -> vault.phoneExportRows(snapshot, byDay) }, active,
            { vault.verifyPhoneExport(snapshot) }, cloudSnapshot = true)
    }

    suspend fun estimate(p: PhoneProfile?) = exclusive { active ->
        val saved = p?.let { configured(it) }
        val epoch = vault.backupEpoch()
        val snapshot = vault.phoneExportSnapshot(cloud = true)
        client(saved?.account, saved?.key ?: newPhoneBackupKey(), active, onEmptyCatalog = {
            if (saved != null && saved.last != 0L) vault.saveBackupProfile(saved.withoutRestorePoint().json())
        }).use {
            val audio by lazy { recordings() }
            val usage = it.estimate(PhoneScope.All, epoch, archive(snapshot, PhoneScope.All, active),
                { audio.clips }, first = saved == null)
            audio.verify()
            vault.verifyPhoneExport(snapshot)
            cloudCheck(epoch == vault.backupEpoch(), CloudIssue.CHANGED)
            usage
        }
    }

    private fun configured(p: PhoneProfile): PhoneProfile {
        val current = profile() ?: throw CloudFailure(CloudIssue.CHANGED)
        cloudCheck(current.key == p.key && current.last == p.last, CloudIssue.CHANGED)
        return current
    }

    private fun journal(backup: PhoneBackup) = AtomicFile(File(app.noBackupFilesDir, backup.cleanupName))
    private fun receipt(file: AtomicFile) = try { file.readFully() } catch (e: FileNotFoundException) {
        if (file.baseFile.exists()) throw e
        null
    }

    private fun cleanupJournal(backup: PhoneBackup): PhoneCleanupJournal {
        val file = journal(backup)
        return PhoneCleanupJournal({ receipt(file) }) { data ->
            val stream = file.startWrite()
            try {
                stream.write(data)
                file.finishWrite(stream)
            } catch (e: Exception) { file.failWrite(stream); throw e }
            cloudCheck(file.readFully().contentEquals(data), CloudIssue.LOCAL)
        }
    }

    suspend fun preview(p: PhoneProfile, keep: Int) = exclusive { active ->
        val saved = configured(p)
        val epoch = vault.backupEpoch()
        client(saved.account, saved.key, active).use {
            val file = journal(it)
            val pending = receipt(file)
            val result = it.preview(keep, epoch, saved.last, pending)
            cloudCheck(epoch == vault.backupEpoch(), CloudIssue.CHANGED)
            if (pending != null && result.reclaim == 0L) file.delete()
            result
        }
    }

    suspend fun cleanup(p: PhoneProfile, preview: CleanupPreview) = exclusive { active ->
        val saved = configured(p)
        val epoch = vault.backupEpoch()
        client(saved.account, saved.key, active).use {
            val pending = cleanupJournal(it)
            it.cleanup(preview, epoch, saved.last, pending.read(), persist = pending.persist) {
                active()
                cloudCheck(epoch == vault.backupEpoch(), CloudIssue.CHANGED)
            }
            journal(it).delete()
            vault.saveBackupProfile(saved.updated(it.uploaded, failure = saved.issue).json())
        }
    }

    private fun recordings(): PhoneRecordings {
        val audio = AudioRuntime.get(app)
        // Keep this check inside the recording supplier. A stale restore point must be revoked
        // before an audio failure, and text-only backups do not need to open the recording store.
        return synchronized(audio.lock) {
            try {
                audio.requireInitialized()
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (failure: Exception) {
                if (audio.cleanupProblem.value != null) throw CloudFailure(CloudIssue.AUDIO_CLEANUP)
                throw failure
            }
            cloudCheck(!audio.explicitCleanupAffectsBackup(), CloudIssue.AUDIO_CLEANUP)
            PhoneRecordings(audio.lock, audio.store, audio::retentionDays) {
                if (audio.segmentDelete.pending() != null) throw PhoneArchiveChanged()
                cloudCheck(vault.pendingActivityAudio().isEmpty() && !vault.hasPendingRemoteAudio(), CloudIssue.AUDIO_CLEANUP)
            }
        }
    }

    suspend fun list(account: CloudAccount, secret: String) = exclusive { active ->
        val result = client(account, secret, active).use { it.restoreList() }
        if (result.points.isEmpty()) profile()?.let { p ->
            if (p.key == secret && p.last != 0L && p.account.provider == account.provider &&
                p.account.endpoint == account.endpoint && p.account.user == account.user && p.account.bucket == account.bucket
            ) vault.saveBackupProfile(p.withoutRestorePoint().json())
        }
        result
    }

    suspend fun withdrawUnconfirmed(account: CloudAccount, secret: String, expected: String) = exclusive { active ->
        client(account, secret, active).use { it.withdrawUnconfirmed(expected) }
    }

    suspend fun restore(account: CloudAccount, key: String, point: PhonePoint): PhoneImportResult = exclusive { active ->
        client(account, key, active).use { backup ->
            backup.restoreText(app.cacheDir, point, vault::backupEpoch) { input ->
                readCloudPhoneArchive({ input }, app.cacheDir, active, publish = { insert ->
                    // A large archive may take minutes to verify. Check again just before the
                    // transaction, keeping the remote request outside the vault lock.
                    val before = vault.backupEpoch()
                    backup.checkPoint(point) { before }
                    vault.restoreCloudRecords {
                        cloudCheck(before == vault.backupEpoch(), CloudIssue.CHANGED)
                        insert()
                    }
                }, insert = vault.cloudRecordRestorer())
            }
        }
    }

    suspend fun audioZip(account: CloudAccount, key: String, point: PhonePoint, open: () -> OutputStream) = exclusive { active ->
        client(account, key, active).use { backup ->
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
        if (error.cloudIssue() in setOf(CloudIssue.OFFLINE, CloudIssue.LIMITED, CloudIssue.BUSY,
                CloudIssue.CHANGED, CloudIssue.LOCAL, CloudIssue.AUDIO_CLEANUP))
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
