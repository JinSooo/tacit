package top.jinso.tacit

import android.app.Application
import top.jinso.tacit.i18n.AppLocale
import android.net.ConnectivityManager
import android.net.Network
import top.jinso.tacit.sync.SyncCoordinator
import top.jinso.tacit.sync.SyncWorker
import top.jinso.tacit.backup.PhoneBackupWorker
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.RecentOperationRecorder
import top.jinso.tacit.data.Vault
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.CaptureStateObserver

class TacitApp : Application() {
    lateinit var prefs: Preferences; private set
    @Volatile private var opened: Vault? = null
    internal val captureState by lazy { CaptureStateObserver(this, { opened }, ::onSendableChange) }
    internal val recentOperations by lazy {
        RecentOperationRecorder(
            destination = { opened?.operationDestination() },
            write = { event, pairing, gap -> vault.writeRecentOperation(event, pairing, gap) },
            read = { at, gap -> vault.recentOperationSnapshot(at, gap) },
        )
    }
    internal val sync by lazy { SyncCoordinator(this) }
    internal val updates by lazy { top.jinso.tacit.data.UpdateCheck(this, BuildConfig.VERSION_NAME) }
    val vault: Vault get() = synchronized(this) {
        opened ?: Vault(this, prefs, AudioRuntime::invalidateTranscript, ::onSendableChange).also {
            it.onBackupDeletion = { PhoneBackupWorker.afterDeletion(this) }
            opened = it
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
        // Unknown decisions keep their durable fences. Local commits must finish before other readers start.
        AudioRuntime.get(this).segmentDelete.recover { null }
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
