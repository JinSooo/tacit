package top.jinso.tacit

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.CaptureStateObserver
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.audio.SegmentDeleteAudio
import top.jinso.tacit.backup.DriveBackupWorker
import top.jinso.tacit.backup.DriveArchiveWorker
import top.jinso.tacit.backup.PhoneBackupWorker
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.RecentOperationRecorder
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.media.MediaImports
import top.jinso.tacit.sync.RelayJournal
import top.jinso.tacit.sync.SyncCoordinator
import top.jinso.tacit.sync.SyncWorker

internal class PhoneLibrary(val vault: Vault, val segments: SegmentDeleteAudio)

/** Recover cached withdrawals and finish local commits before publishing either reader.
 * A decision that still belongs to the computer keeps its original fence. */
internal fun openPhoneLibrary(
    context: Context, prefs: Preferences, store: EncryptedAudioStore, lock: Any,
    onTranscriptInvalidated: (String) -> Unit = {}, onSendableChange: () -> Unit = {},
    onBackupDeletion: () -> Unit = {},
    onArchiveInvalidated: (Boolean) -> Unit = {},
): PhoneLibrary {
    val vault = Vault(context, prefs, onTranscriptInvalidated, onSendableChange, onBackupDeletion, onArchiveInvalidated)
    try {
        vault.resumeBackupDeletions()
        val connection = vault.syncConnection()
        if (connection?.has("relayJournal") == true) {
            connection.liveDestination()?.let { destination ->
                RelayJournal(connection, { vault.saveSyncConnection(connection) }).recoverAudioHolds(vault, destination)
            }
        }
        val segments = SegmentDeleteAudio(store, vault, lock)
        segments.recover { null }
        return PhoneLibrary(vault, segments)
    } catch (failure: Throwable) {
        vault.close()
        throw failure
    }
}

class TacitApp : Application() {
    lateinit var prefs: Preferences; private set
    @Volatile private var opened: PhoneLibrary? = null
    internal val captureState by lazy { CaptureStateObserver(this, { opened?.vault }, ::onSendableChange) }
    internal val recentOperations by lazy {
        RecentOperationRecorder(
            destination = { opened?.vault?.operationDestination() },
            write = { event, pairing, gap -> vault.writeRecentOperation(event, pairing, gap) },
            read = { at, gap -> vault.recentOperationSnapshot(at, gap) },
        )
    }
    internal val sync by lazy { SyncCoordinator(this) }
    internal val media by lazy { MediaImports(this) }
    internal val updates by lazy { top.jinso.tacit.data.UpdateCheck(this, BuildConfig.VERSION_NAME) }
    val vault: Vault get() = library.vault

    // Audio initialization already owns this lock. A separate app lock would let
    // a competing first reader wait for audio while audio waits for the library.
    internal val library: PhoneLibrary get() {
        opened?.let { return it }
        val audio = AudioRuntime.get(this)
        return synchronized(audio.lock) {
            opened ?: openPhoneLibrary(this, prefs, audio.store, audio.lock,
                AudioRuntime::invalidateTranscript, ::onSendableChange,
                onBackupDeletion = { PhoneBackupWorker.afterDeletion(this) },
                onArchiveInvalidated = { retry ->
                    audio.playback.stopArchiveLine()
                    if (retry) runCatching { DriveArchiveWorker.afterWithdrawal(this) }
                }).also {
                opened = it
                // KEEP also repairs an interrupted first backup without rescheduling an existing job.
                runCatching { if (it.vault.hasBackupProfile()) PhoneBackupWorker.schedule(this) }
                runCatching { if (it.vault.drivePlan()?.enabled == true) DriveBackupWorker.schedule(this) }
                runCatching { DriveArchiveWorker.ifDue(this, it.vault) }
            }
        }
    }

    private fun onSendableChange() { SyncWorker.enqueue(this, newRecord = true) }

    internal fun resumeSummaryWorker() {
        Thread({
            // Opening can fail while keys or the database are unavailable. Let the foreground offer a retry.
            val enabled = runCatching { vault.summaryModel()?.optBoolean("enabled") == true }.getOrDefault(false)
            if (enabled) top.jinso.tacit.summary.SummaryWorker.apply(this, true)
        }, "tacit-summary-start").apply { isDaemon = true }.start()
    }

    override fun onCreate() {
        super.onCreate()
        if (getProcessName().endsWith(":qnn") || getProcessName().endsWith(":qwen")) return
        AppLocale.initialize(this)
        prefs = Preferences(this)
        top.jinso.tacit.audio.CallTrial.initialize(this)
        prefs.dropRemovedSettings()
        top.jinso.tacit.sources.Sources.retireRemovedCollectors(this)
        // Before maintenance or models: the one-time move to phone-owned retention and "me". Every audio query,
        // cleanup, sync and disconnect waits for the same barrier, so starting it here only saves time.
        AudioController(this).ensureLocalAudioInitialized()
        top.jinso.tacit.audio.AudioMaintenanceWorker.schedule(this)
        captureState.start()
        resumeSummaryWorker()
        Thread({ top.jinso.tacit.data.LegacyFiles.remove(noBackupFilesDir) }, "tacit-legacy-cleanup").apply { isDaemon = true }.start()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) { SyncWorker.enqueue(this@TacitApp) }
            }
        )
    }
}
