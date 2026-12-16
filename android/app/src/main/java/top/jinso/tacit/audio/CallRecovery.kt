package top.jinso.tacit.audio

import java.security.MessageDigest
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.launch

/** Only the choice survives. Never persist a Binder owner, port, pairing code or capture token. */
internal class CallChoice(val installations: Set<String>) {
    fun matching(installed: List<CallApp>) = installed.filter { fingerprint(it) in installations }

    companion object {
        fun from(apps: List<CallApp>) = CallChoice(apps.mapTo(mutableSetOf(), ::fingerprint))

        private fun fingerprint(app: CallApp): String {
            val identity = "${app.packageName}:${app.uid}:${app.installedAt}"
            return Base64.getUrlEncoder().withoutPadding().encodeToString(
                MessageDigest.getInstance("SHA-256").digest(identity.toByteArray()))
        }
    }
}

internal enum class CallRestore {
    Recorder, Microphone, Wifi, Connecting, Wireless, Notifications, Apps, Pair, Connection, StopNotSaved,
}

/** A quick recovery cancels the alert. Reuse Android's existing daily resume prompt if present. */
internal suspend fun StateFlow<CallRestore?>.watchCallInterruptions(
    refresh: () -> Unit, dailyPromptVisible: () -> Boolean, alert: () -> Unit,
    grace: suspend () -> Unit = { delay(30_000) },
) {
    collectLatest { state ->
        if (state == null) return@collectLatest
        refresh()
        if (state == CallRestore.Wifi || state == CallRestore.Recorder) grace()
        if (state != CallRestore.Recorder || !dailyPromptVisible()) alert()
    }
}

/**
 * One pending request per interruption. The recorder supplies a fresh owner only after it starts.
 * A ready or disabled session clears the request, detaching the network listener and all retries.
 */
internal class CallRecovery(
    scope: CoroutineScope,
    private val window: TrialWindow,
    private val pending: StateFlow<CallChoice?>,
    private val wifiChanges: () -> Flow<Unit>,
    private val wifi: () -> Boolean,
    private val eligible: (CallChoice) -> List<CallApp>,
    private val connect: (Any, List<CallApp>) -> Unit,
    private val status: (CallChoice, CallRestore) -> Unit,
    private val backoff: List<Long> = listOf(2_000, 8_000),
) {
    private val recorder = MutableStateFlow<Any?>(null)
    private val retry = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    private val starts = ArrayDeque<Long>()

    init {
        scope.launch {
            combine(pending, recorder) { choice, owner -> choice to owner }.collectLatest { (choice, owner) ->
                if (choice == null) return@collectLatest
                if (owner == null) {
                    status(choice, CallRestore.Recorder)
                    return@collectLatest
                }
                // Each subscription reports the current network as well as subsequent changes.
                var initial = true
                merge(wifiChanges(), retry).conflate().collect {
                    try {
                        restore(choice, owner, initial)
                    } catch (cancel: CancellationException) {
                        throw cancel
                    } catch (_: Exception) {
                        // A platform service can be unavailable during startup. Keep listening for
                        // the next network or foreground event instead of losing the supervisor.
                        status(choice, CallRestore.Connection)
                    }
                    initial = false
                }
            }
        }
    }

    fun recorder(owner: Any?) { recorder.value = owner }
    fun onResume() {
        if (recorder.value == null) pending.value?.let { status(it, CallRestore.Recorder) }
        else retry.tryEmit(Unit)
    }

    // A worker that acknowledges and dies immediately would otherwise reset the retry budget
    // on every handshake. After three starts in 30 s, await a network change or foreground visit.
    private fun tooManyRestarts(): Boolean {
        val now = System.nanoTime()
        while (starts.isNotEmpty() && now - starts.first() >= 30_000_000_000L) starts.removeFirst()
        if (starts.size >= 3) return true
        starts.addLast(now)
        return false
    }

    private suspend fun restore(choice: CallChoice, owner: Any, initial: Boolean) {
        fun current() = pending.value === choice && recorder.value === owner
        var attempts = 0
        while (current()) {
            if (!wifi()) return status(choice, CallRestore.Wifi)
            if (initial && attempts == 0 && tooManyRestarts()) return status(choice, CallRestore.Connection)
            status(choice, CallRestore.Connecting)
            val apps = eligible(choice)
            // A stop while looking up packages must win, even if the very same apps are enabled again.
            synchronized(window) {
                if (!current()) return
                connect(owner, apps)
            }
            val stage = window.state.first { it != TrialStage.Connecting }
            if (!current() || stage == TrialStage.Waiting || stage == TrialStage.Recording) return
            if (!wifi()) return status(choice, CallRestore.Wifi)
            val problem = when (stage) {
                TrialStage.RecorderNeeded -> CallRestore.Recorder
                TrialStage.NotificationNeeded -> CallRestore.Notifications
                TrialStage.AppsNeeded -> CallRestore.Apps
                TrialStage.PairFailed -> CallRestore.Pair
                TrialStage.PortNeeded -> CallRestore.Wireless
                else -> CallRestore.Connection
            }
            if ((problem != CallRestore.Wireless && problem != CallRestore.Connection) || attempts >= backoff.size)
                return status(choice, problem)
            delay(backoff[attempts++])
        }
    }
}
