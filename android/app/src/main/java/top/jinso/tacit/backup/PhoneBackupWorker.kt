package top.jinso.tacit.backup

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import androidx.work.*
import java.io.InputStream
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
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioPolicy
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.audio.canProcessAt
import top.jinso.tacit.audio.microphoneClip
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.InvalidPhoneArchive
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.PhoneImportResult
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.readCloudPhoneArchive
import top.jinso.tacit.data.writePhoneArchive
import top.jinso.tacit.sync.MacUnavailable

internal class PhoneProfile(
    val account: CloudAccount, val key: String, val scope: PhoneScope = PhoneScope.All,
    val last: Long = 0, val clips: Int = 0, val issue: CloudIssue? = null,
    private val month: String = "", private val uploaded: Long = 0, val lineCatalog: String? = null,
) {
    fun withoutRestorePoint() = PhoneProfile(account, key, scope, issue = issue, month = month, uploaded = uploaded)

    fun uploadedThisMonth() = if (month == YearMonth.now().toString()) uploaded else 0L

    fun updated(bytes: Long, point: PhonePoint? = null, failure: CloudIssue? = null,
                catalog: String? = if (point == null) lineCatalog else null) =
        PhoneProfile(account, key, point?.scope ?: scope, point?.time ?: last, point?.clips ?: clips,
            failure, YearMonth.now().toString(), uploadedThisMonth() + bytes, catalog)

    fun json(): JSONObject = JSONObject().put("account", account.localJson()).put("key", key)
        .put("audio", scope.audio).put("private", scope.privateText).put("last", last)
        .put("clips", clips).put("month", month).put("uploaded", uploaded).put("lineCatalog", lineCatalog)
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
            data.optString("month"), data.optLong("uploaded"), data.optString("lineCatalog").takeIf { it.length == 64 })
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
    private val retentionDays: () -> Int, playable: ((String, String) -> Boolean)? = null,
    private val forArchive: Boolean = false,
    private val checkPending: () -> Unit,
) {
    private val revision: Long
    private var earliest: Long? = null
    val clips: List<PhoneClip>
    private val index: PhoneRecordingIndex?

    init {
        synchronized(lock) {
            revision = store.audioDeleteRevision
            verifyLocked()
            val now = System.currentTimeMillis()
            val days = retentionDays()
            val selected = store.clips().filter { clip ->
                store.exists(clip.audioClipId()) && !AudioPolicy.expired(clip.getLong("start"), now, days) &&
                    (!forArchive || microphoneClip(clip) && !clip.optBoolean("pendingImport") && clip.canProcessAt(now, days))
            }
            index = playable?.takeIf { selected.isNotEmpty() }?.let { PhoneRecordingIndex(selected, store.transcripts(), it) }
            clips = selected.map { clip ->
                val id = clip.audioClipId()
                val start = clip.getLong("start")
                val samples = clip.getInt("samples")
                earliest = minOf(earliest ?: start, start)
                val source = index?.let { entries -> PhoneClipSource(id, samples) { entries.publication(id) } }
                PhoneClip(start, source) {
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

    fun observe(record: JSONObject) {
        synchronized(lock) { index?.observe(record) }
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

    // Publish the local read permission and retire pending/playing requests under the same
    // lock used by playLine's last authorization. Local playback has a different owner.
    private fun updateLineAccess(before: PhoneProfile?, after: PhoneProfile?, catalog: PhoneLineCatalog? = null) {
        val playback = if (before?.lineCatalog != null && before.lineCatalog != after?.lineCatalog)
            AudioRuntime.get(app).playback else null
        synchronized(vault) {
            try { vault.saveBackupProfile(after?.json(), catalog) }
            finally { playback?.stopBackupLine() }
        }
    }

    suspend fun stop() = exclusive {
        val saved = profile()
        saved?.let { p -> PhoneBackup(null, p.key).use { journal(it).delete() } }
        updateLineAccess(saved, null)
        PhoneBackupWorker.stop(app)
    }

    // Look only at local, committed receipts for the records on this page. Opening a transcript
    // never contacts the storage provider, reads any PCM or asks a paired device for credentials.
    suspend fun lineChoices(records: List<HistoryRecord>): Map<String, Map<Int, PhoneLine>> = withContext(Dispatchers.IO) {
        if (records.isEmpty()) return@withContext emptyMap()
        val choices = mutableMapOf<String, Map<Int, PhoneLine>>()
        fun collect(key: String, epoch: String, digest: String, fromArchive: Boolean) {
            PhoneBackup(null, key).use { reader ->
                for (shown in records) {
                    ensureActive()
                    if (shown.sensitivity != "normal" || shown.corrected || shown.corrects != null || shown.redactions != 0) continue
                    val receipt = (if (fromArchive) vault.archiveLine(shown.id) else vault.backupLines(shown.id)) ?: continue
                    val record = vault.wire(shown.id)?.let(::JSONObject) ?: continue
                    if (record.optString("body") != shown.body) continue
                    val lines = try {
                        reader.localLines(PhoneLineAccess(record, epoch, digest, receipt, fromArchive))
                    } catch (_: CloudFailure) { continue }
                    catch (_: org.json.JSONException) { continue }
                    val clip = lines.values.firstOrNull()?.audio?.clipId ?: continue
                    val allowed = if (fromArchive) vault.hasArchiveLineSource(clip, shown.id)
                        else vault.hasBackupLineSource(clip, shown.id)
                    if (!allowed) continue
                    // Existing direct access stays first. Do not silently try
                    // another provider after a failed authorization or read.
                    choices[shown.id] = (lines - vault.phoneRelistenLines(shown.id).keys) + choices[shown.id].orEmpty()
                }
            }
        }
        // A malformed or retired grant must not mask the other provider.
        // Neither source is trusted without the separate live playback check.
        fun independent(read: () -> Unit) {
            try { read() }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { }
        }
        independent {
            val saved = profile()?.takeIf { it.scope.audio && it.last > 0 }
            if (saved?.lineCatalog != null) collect(saved.key, vault.backupEpoch(), saved.lineCatalog, false)
        }
        independent {
            val grant = vault.driveArchive()
            if (grant != null && grant.plan.readable && grant.plan.epoch == vault.archiveEpoch()) {
                collect(grant.drive.key, checkNotNull(grant.plan.epoch), checkNotNull(grant.plan.digest), true)
            }
        }
        choices
    }

    // A read must never make "stop backup" wait for the network. Serialize only the bounded
    // playback buffers, independently of writes. Navigation and another tap invalidate the owner.
    suspend fun playLine(line: PhoneLine, owner: Any) {
        val audio = AudioRuntime.get(app)
        val playback = audio.playback
        val request = playback.toggle(line.key, owner, line.audio) ?: return
        try {
            withContext(Dispatchers.IO) {
                lineReader.withLock {
                    val context = currentCoroutineContext()
                    fun active() {
                        context.ensureActive()
                        if (!playback.isActive(request)) throw CancellationException()
                    }
                    active()
                    val changes = if (line.fromArchive) vault.archiveChanges else vault.backupChanges
                    val generation = changes.value
                    val saved = if (line.fromArchive) null else profile() ?: throw CloudFailure(CloudIssue.CHANGED)
                    val grant = if (line.fromArchive) vault.driveArchive() ?: throw CloudFailure(CloudIssue.CHANGED) else null
                    val snapshot = vault.phoneExportSnapshot(cloud = true)
                    val revision = synchronized(audio.lock) {
                        audio.requireInitialized()
                        audio.store.audioDeleteRevision
                    }
                    val root = line.audio.recordId
                    fun authorized(use: (PhoneLineAccess) -> Unit) = synchronized(audio.lock) {
                        synchronized(vault) {
                            active()
                            cloudCheck(!audio.clearingAudio && !audio.store.conversationDeletePending &&
                                audio.store.audioDeleteRevision == revision && audio.segmentDelete.pending() == null &&
                                vault.pendingActivityAudio().isEmpty() && vault.pendingExplicitAudio() == null,
                                CloudIssue.CHANGED)
                            vault.verifyPhoneExport(snapshot)
                            cloudCheck(changes.value == generation && line.line !in vault.phoneRelistenLines(root), CloudIssue.CHANGED)
                            val record = vault.wire(root)?.let(::JSONObject) ?: throw CloudFailure(CloudIssue.CHANGED)
                            if (grant != null) {
                                val live = vault.driveArchive() ?: throw CloudFailure(CloudIssue.CHANGED)
                                cloudCheck(live.drive.key == grant.drive.key && live.drive.target == grant.drive.target &&
                                    live.plan.readable && live.plan.digest == line.catalog && live.plan.epoch == line.epoch &&
                                    vault.hasArchiveLineSource(line.first.clip, root), CloudIssue.CHANGED)
                                val receipt = vault.archiveLine(root) ?: throw CloudFailure(CloudIssue.CHANGED)
                                use(PhoneLineAccess(record, vault.archiveEpoch(), line.catalog, receipt, fromArchive = true))
                            } else {
                                cloudCheck(checkNotNull(saved).scope.audio && saved.last > 0 &&
                                    vault.hasBackupLineSource(line.first.clip, root), CloudIssue.CHANGED)
                                val receipt = vault.backupLines(root) ?: throw CloudFailure(CloudIssue.CHANGED)
                                use(PhoneLineAccess(record, vault.backupEpoch(), saved.lineCatalog.orEmpty(), receipt))
                            }
                        }
                    }
                    val reader = if (grant == null) client(checkNotNull(saved).account, saved.key, ::active) else {
                        // Check the live local source before even discovering a
                        // computer. The transfer checks its grant on each call.
                        authorized { cloudCheck(it.epoch == line.epoch && it.version == line.version, CloudIssue.CHANGED) }
                        val remote = try { app.sync.driveTransfer(grant.drive.target).archiveStorage(grant.session, ::active) }
                        catch (_: MacUnavailable) { throw CloudFailure(CloudIssue.OFFLINE) }
                        catch (_: DriveFailure) { throw CloudFailure(CloudIssue.ACCESS) }
                        PhoneBackup(remote, grant.drive.key, ::active, journal = vault.backupJournal,
                            directory = ArchiveIndex(line.catalog))
                    }
                    reader.use {
                        reader.readLine(line, ::authorized) { pcm ->
                            val samples = java.nio.ByteBuffer.wrap(pcm).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                            val values = FloatArray(samples.remaining()) { samples.get() / 32768f }
                            try { audio.play(request, values) } finally { values.fill(0f) }
                        }
                    }
                }
            }
        } catch (failure: Throwable) {
            playback.finish(request)
            throw failure
        }
    }

    suspend fun backUp(request: PhoneProfile? = null): PhonePoint? = exclusive { active ->
        val old = profile()
        val p = request ?: old ?: return@exclusive null
        cloudCheck(old == null || old.key == p.key, CloudIssue.CHANGED)
        var saved = old ?: p
        val backup = client(p.account, p.key, active, onEmptyCatalog = {
            if (old != null && saved.last != 0L) {
                // A revocation is durable before the replacement upload, which can fail or be cancelled.
                val prior = saved
                saved = prior.withoutRestorePoint()
                updateLineAccess(prior, saved)
            }
        })
        try {
            val point = backup.use {
                val epoch = vault.backupEpoch()
                val snapshot = vault.phoneExportSnapshot(cloud = true)
                val audio by lazy { recordings(vault::hasBackupLineSource) }
                val check = {
                    active()
                    vault.verifyPhoneExport(snapshot)
                    cloudCheck(vault.backupEpoch() == epoch, CloudIssue.CHANGED)
                }
                var published = false
                try {
                    vault.discardStagedPhoneLines()
                    val observe: ((JSONObject) -> Unit)? = if (p.scope.audio) { record -> audio.observe(record) } else null
                    it.save(p.scope, epoch, archive = archive(snapshot, p.scope, active, observe),
                        recordings = { audio.clips }, verify = check, verifyAudio = {
                            audio.verify()
                            // A request may have been received during the remote block lookup,
                            // even before a single local sample has changed.
                            vault.verifyPhoneExport(snapshot)
                        },
                        cleanupJournal = cleanupJournal(backup),
                        stageLines = if (p.scope.audio) vault::stagePhoneLines else null,
                        commit = { created, receipt ->
                            published = true
                            val catalog = backup.lineCatalog
                            val profile = saved.updated(backup.uploaded, created, catalog = catalog?.digest).json()
                            val complete = {
                                active()
                                vault.completePhoneBackup(epoch, snapshot, profile, receipt, catalog)
                            }
                            if (p.scope.audio) audio.commit(complete) else complete()
                        })
                } catch (failure: Exception) {
                    // The success transaction already promoted the batch. A failed cleanup
                    // cannot publish anything, and startup also drops provisional rows.
                    try { vault.discardStagedPhoneLines() }
                    catch (cleanup: Exception) { failure.addSuppressed(cleanup) }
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

    private fun archive(snapshot: Vault.ExportSnapshot, scope: PhoneScope, active: () -> Unit,
                        observe: ((JSONObject) -> Unit)? = null): (OutputStream) -> Unit = { out ->
        // Let prepareCatalog revoke an older generation before checking the local queue.
        cloudCheck(!vault.hasPendingRemoteAudio(), CloudIssue.AUDIO_CLEANUP)
        writePhoneArchive({ out }, {}, app.prefs.device, scope.privateText, ZoneId.systemDefault(),
            Instant.now(), { byDay -> vault.phoneExportRows(snapshot, byDay) }, active,
            { vault.verifyPhoneExport(snapshot) }, cloudSnapshot = true, onArchivedAudio = observe)
    }

    private fun documents(active: () -> Unit) =
        PhoneBackupDocument(app.cacheDir, vault::backupEpoch, active, vault.backupJournal)

    fun writeArchive(grant: ArchiveGrant, generation: Long, remote: PhoneStorage, active: () -> Unit) {
        val epoch = vault.archiveEpoch()
        val snapshot = vault.phoneExportSnapshot(cloud = true)
        val index = grant.plan.writer()
        val writer = PhoneBackup(remote, grant.drive.key, active, journal = vault.backupJournal,
            currentEpoch = vault::archiveEpoch, directory = index)
        writer.use {
            try {
                vault.discardArchiveLines()
                it.publishArchive(grant.plan, epoch,
                    text = { out, observe -> archive(snapshot, PhoneScope.All, active, observe)(out) },
                    recordings = { recordings(vault::hasArchiveLineSource, forArchive = true) },
                    previous = vault::archiveLine,
                    eligible = { clip, root -> vault.hasArchiveLineSource(clip, root) && vault.phoneRelistenLines(root).isEmpty() },
                    verify = {
                        active()
                        vault.verifyPhoneExport(snapshot)
                    }, stage = vault::stageArchiveLines,
                ) { catalog, receipt, retained ->
                    vault.completeDriveArchive(grant, generation, epoch, snapshot, catalog, receipt,
                        System.currentTimeMillis(), retained, index.revision, index.audit)
                }
            } catch (failure: Exception) {
                try { vault.discardArchiveLines() } catch (cleanup: Exception) { failure.addSuppressed(cleanup) }
                throw failure
            }
        }
    }

    // Separate key, no account lookup, no profile or WorkManager updates.
    suspend fun saveDocument(key: String, target: PhoneDocumentTarget) = target.create {
        exclusive { active -> writeDocument(key, target, active) }
    }

    // The independent drive worker owns its own transfer lock. Both paths
    // read immutable export snapshots, with no recorder lock held across IO.
    fun writeDocument(key: String, target: PhoneDocumentSink, active: () -> Unit) {
        val epoch = vault.backupEpoch()
        val snapshot = vault.phoneExportSnapshot(cloud = true)
        val audio = recordings()
        documents(active).save(key, target, epoch, archive(snapshot, PhoneScope.All, active), { audio.clips },
            verifyBlock = {
                audio.verify()
                vault.verifyPhoneExport(snapshot)
            }, verify = {
                active()
                audio.commit {
                    vault.verifyPhoneExport(snapshot)
                    cloudCheck(vault.backupEpoch() == epoch, CloudIssue.CHANGED)
                }
            })
    }

    suspend fun inspectDocument(key: String, open: () -> InputStream) = exclusive { active ->
        documents(active).read(key, open, DocumentPart.VERIFY, null) { backup, point ->
            backup.inspectRecovery(app.cacheDir, point, vault::backupEpoch)
        }
    }

    private fun folder(uri: Uri, key: String, active: () -> Unit, selected: ArchiveSelection? = null) =
        PhoneBackup(ArchiveFolder(app, uri, active), key, active, journal = vault.backupJournal,
            directory = ArchiveIndex(selected?.digest))

    suspend fun listArchive(uri: Uri, key: String) = exclusive { active ->
        folder(uri, key, active).use { reader ->
            reader.archiveSelection { vault.archiveRecoveryEpoch(key, it) }
        }
    }

    suspend fun inspectArchive(uri: Uri, key: String, selected: ArchiveSelection, point: PhonePoint) = exclusive { active ->
        folder(uri, key, active, selected).use {
            it.inspectArchive(app.cacheDir, point, { vault.archiveRecoveryEpoch(key, selected) })
        }
    }

    suspend fun restoreArchive(uri: Uri, key: String, selected: ArchiveSelection, point: PhonePoint) = exclusive { active ->
        folder(uri, key, active, selected).use {
            restoreText(it, point, active, { vault.archiveRecoveryEpoch(key, selected) },
                publish = { insert -> vault.restoreArchiveRecords(key, selected, insert) })
        }
    }

    suspend fun archiveAudioZip(
        uri: Uri, key: String, selected: ArchiveSelection, point: PhonePoint,
        target: PhoneDocumentTarget, day: PhoneAudioDay?,
    ) = target.create {
        exclusive { active ->
            folder(uri, key, active, selected).use { backup ->
                val valid = { vault.archiveRecoveryEpoch(key, selected) }
                target.writeVerified(active) { open -> backup.exportAudio(app.cacheDir, point, valid, day, open) }
                backup.checkPoint(point, valid)
            }
        }
    }

    suspend fun inspectCloud(account: CloudAccount, key: String, point: PhonePoint) = exclusive { active ->
        client(account, key, active).use { it.inspectRecovery(app.cacheDir, point, vault::backupEpoch) }
    }

    suspend fun restoreDocument(key: String, point: PhonePoint, open: () -> InputStream) = exclusive { active ->
        documents(active).read(key, open, DocumentPart.TEXT, point) { backup, selected ->
            restoreText(backup, selected, active)
        }
    }

    suspend fun documentAudioZip(
        key: String, point: PhonePoint, open: () -> InputStream, target: PhoneDocumentTarget, day: PhoneAudioDay? = null,
    ) = target.create {
        exclusive { active ->
            documents(active).read(key, open, DocumentPart.AUDIO, point, day) { backup, selected ->
                target.writeVerified(active) { output ->
                    backup.exportAudio(app.cacheDir, selected, vault::backupEpoch, day, output)
                }
                backup.checkPoint(selected, vault::backupEpoch)
            }
        }
    }

    suspend fun estimate(p: PhoneProfile?) = exclusive { active ->
        val saved = p?.let { configured(it) }
        val epoch = vault.backupEpoch()
        val snapshot = vault.phoneExportSnapshot(cloud = true)
        client(saved?.account, saved?.key ?: newPhoneBackupKey(), active, onEmptyCatalog = {
            if (saved != null && saved.last != 0L) updateLineAccess(saved, saved.withoutRestorePoint())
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
        client(saved.account, saved.key, active).use { backup ->
            val pending = cleanupJournal(backup)
            backup.cleanup(preview, epoch, saved.last, pending.read(), persist = pending.persist, onCatalog = { retained ->
                val catalog = retained.takeIf { saved.lineCatalog != null }
                updateLineAccess(saved, saved.updated(backup.uploaded, failure = saved.issue, catalog = catalog?.digest), catalog)
            }) {
                active()
                cloudCheck(epoch == vault.backupEpoch(), CloudIssue.CHANGED)
            }
            journal(backup).delete()
        }
    }

    private fun recordings(playable: ((String, String) -> Boolean)? = null, forArchive: Boolean = false): PhoneRecordings {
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
            PhoneRecordings(audio.lock, audio.store, audio::retentionDays, playable, forArchive) {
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
            ) updateLineAccess(p, p.withoutRestorePoint())
        }
        result
    }

    suspend fun withdrawUnconfirmed(account: CloudAccount, secret: String, expected: String) = exclusive { active ->
        client(account, secret, active).use { it.withdrawUnconfirmed(expected) }
    }

    suspend fun restore(account: CloudAccount, key: String, point: PhonePoint): PhoneImportResult = exclusive { active ->
        client(account, key, active).use { restoreText(it, point, active) }
    }

    private fun restoreText(
        backup: PhoneBackup, point: PhonePoint, active: () -> Unit, localEpoch: () -> String = vault::backupEpoch,
        publish: (() -> PhoneImportResult) -> PhoneImportResult = vault::restoreCloudRecords,
    ) =
        backup.restoreText(app.cacheDir, point, localEpoch) { input ->
            readCloudPhoneArchive({ input }, app.cacheDir, active, publish = { insert ->
                // A large archive may take minutes to verify. Check again just before the
                // transaction, keeping the remote request outside the vault lock.
                val before = localEpoch()
                backup.checkPoint(point) { before }
                publish {
                    cloudCheck(before == localEpoch(), CloudIssue.CHANGED)
                    insert().also { active() }
                }
            }, insert = vault.cloudRecordRestorer())
        }

    suspend fun recordingDays(account: CloudAccount, key: String, point: PhonePoint) = exclusive { active ->
        client(account, key, active).use { it.recordingDays(point, vault::backupEpoch) }
    }

    suspend fun audioZip(
        account: CloudAccount, key: String, point: PhonePoint, day: PhoneAudioDay? = null, open: () -> OutputStream,
    ) = exclusive { active ->
        client(account, key, active).use { backup ->
            backup.exportAudio(app.cacheDir, point, vault::backupEpoch, day, open)
        }
    }

    private companion object {
        val mutex = Mutex()
        val lineReader = Mutex()
    }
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
