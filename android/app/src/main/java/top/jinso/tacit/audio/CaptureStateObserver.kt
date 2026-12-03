package top.jinso.tacit.audio

import android.Manifest
import android.app.Activity
import android.app.AppOpsManager
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import android.os.SystemClock
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.CaptureState
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sync.SyncWorker
import java.util.concurrent.Executors

/** Samples device settings without occupying the Vault lock on the microphone or UI thread. */
internal class CaptureStateObserver(private val app: TacitApp, private val openVault: () -> Vault?) {
    private val writer = Executors.newSingleThreadExecutor { Thread(it, "tacit-capture-state").apply { isDaemon = true } }
    private var lastMicrophone: Pair<SyncDestination, CaptureState>? = null
    private var lastMicrophoneAt = 0L

    fun start() {
        submit {
            app.vault
            sample()
        }
    }

    @Synchronized fun sample(activity: Activity? = null) {
        runCatching {
            val vault = openVault()
            val destination = vault?.operationDestination()
            val permission = microphone(activity, decisionReturned = false)
            if (vault != null && destination != null) {
                persist(vault, destination, source(), permission)
            }
        }
    }

    @Synchronized fun sourceChanged() {
        runCatching {
            val vault = openVault() ?: return
            val destination = vault.operationDestination() ?: return
            persist(vault, destination, source())
        }
    }

    @Synchronized fun microphoneChanged(activity: Activity? = null, decisionReturned: Boolean = false, poll: Boolean = false) {
        runCatching {
            val vault = openVault()
            val destination = vault?.operationDestination()
            if (poll && destination == null) return
            val state = microphone(activity, decisionReturned)
            if (vault == null || destination == null) return
            val key = destination to state
            val elapsed = SystemClock.elapsedRealtime()
            // AudioRecord polls roughly every second. Coalesce identical probes before touching the Vault.
            if (poll && lastMicrophone == key && elapsed - lastMicrophoneAt < 60_000L) return
            lastMicrophone = key
            lastMicrophoneAt = elapsed
            persist(vault, destination, state)
        }
    }

    private fun source() = if (app.prefs.audioCaptureWanted) CaptureState.ENABLED else CaptureState.DISABLED

    private fun microphone(activity: Activity?, decisionReturned: Boolean): CaptureState {
        return runCatching {
            val granted = app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            val prefs = app.prefs
            val known = prefs.microphonePermissionKnown || granted || decisionReturned || prefs.audioCaptureWanted ||
                activity?.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) == true
            // Keep only the fact that Android has disclosed a decision, including before pairing.
            if (known && !prefs.microphonePermissionKnown) prefs.microphonePermissionKnown = true
            microphonePermission(granted, known, if (granted) recordAudioMode() else null)
        }.getOrDefault(CaptureState.UNKNOWN)
    }

    @Suppress("DEPRECATION") // The non-noting AppOps check was renamed in API 29.
    private fun recordAudioMode(): Int {
        val ops = app.getSystemService(AppOpsManager::class.java)
        val uid = Process.myUid()
        return if (Build.VERSION.SDK_INT >= 29) ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_RECORD_AUDIO, uid, app.packageName)
        else ops.checkOpNoThrow(AppOpsManager.OPSTR_RECORD_AUDIO, uid, app.packageName)
    }

    private fun persist(vault: Vault, destination: SyncDestination, vararg states: CaptureState) {
        val observedAt = System.currentTimeMillis()
        submit {
            val added = vault.withOperationJournal(destination) {
                var changed = false
                for (state in states) {
                    if (captureState(state, observedAt)) changed = true
                }
                changed
            }
            if (added == true) SyncWorker.enqueue(app, newRecord = true)
        }
    }

    private fun submit(block: () -> Unit) {
        runCatching { writer.execute { runCatching(block) } }
    }
}

internal fun microphonePermission(granted: Boolean, decisionKnown: Boolean, appOp: Int?): CaptureState = when {
    !granted -> if (decisionKnown) CaptureState.DENIED else CaptureState.UNDETERMINED
    appOp == AppOpsManager.MODE_IGNORED || appOp == AppOpsManager.MODE_ERRORED -> CaptureState.DENIED
    appOp == AppOpsManager.MODE_ALLOWED || appOp == AppOpsManager.MODE_FOREGROUND ||
        appOp == AppOpsManager.MODE_DEFAULT -> CaptureState.GRANTED
    else -> CaptureState.UNKNOWN
}
