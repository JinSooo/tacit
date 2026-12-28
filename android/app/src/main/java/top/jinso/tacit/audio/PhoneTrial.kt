package top.jinso.tacit.audio

import android.content.Context
import android.os.SystemClock
import androidx.annotation.RequiresApi
import androidx.core.content.edit
import io.github.muntashirakon.adb.LocalTrialLink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal enum class TrialStage {
    Idle, EnterCode, Pairing, Paired, Connecting, Waiting, Recording,
    PairFailed, PortNeeded, ConnectionFailed, RecorderNeeded, NotificationNeeded,
    AppsNeeded, Interrupted, PairPortNeeded, ManualPair, StartNotSaved,
}

internal enum class TrialEvent { Ready, Stopped, Interrupted }

internal class TrialWindow(
    private val onSession: (TrialEvent) -> Boolean = { true },
    private val now: () -> Long = SystemClock::elapsedRealtime,
) {
    private val mutable = MutableStateFlow(TrialStage.Idle)
    val state = mutable.asStateFlow()
    private val result = MutableStateFlow<CallLevels?>(null)
    val lastCall = result.asStateFlow()
    private var current: Attempt? = null

    class Attempt(val owner: Any?, started: Long, val replyId: String?, val apps: List<CallApp>,
        val withPort: Boolean,
        val close: () -> Unit) {
        internal val expires = started + if (replyId != null) CODE_TIMEOUT else CONNECTION_TIMEOUT
        internal var armed = false
        internal var claimed = false
    }

    @Synchronized fun begin(owner: Any?, replyId: String? = null, apps: List<CallApp> = emptyList(),
        withPort: Boolean = false, close: () -> Unit): Attempt? {
        if (current != null) return null
        require(replyId == null || owner == null)
        require(apps.isEmpty() || owner != null && apps.distinctBy { it.uid }.size == apps.size &&
            apps.distinctBy { it.packageName }.size == apps.size)
        return Attempt(owner, now(), replyId, apps.toList(), withPort, close).also {
            current = it
            mutable.value = when {
                replyId != null -> TrialStage.EnterCode
                owner == null -> TrialStage.Pairing
                else -> TrialStage.Connecting
            }
        }
    }

    @Synchronized fun selectedApps() = current?.apps.orEmpty()

    // The system can accept a notification but never present its reply control.
    // Retire just that pending reply. A racing reply or a live recorder wins.
    @Synchronized fun switchToManualPairing() {
        val attempt = current ?: return
        if (attempt.replyId != null && mutable.value == TrialStage.EnterCode)
            finish(attempt, if (attempt.withPort) TrialStage.PairPortNeeded else TrialStage.ManualPair)
    }

    @Synchronized fun takeReply(id: String, stage: TrialStage): Boolean {
        val attempt = current ?: return false
        if (attempt.replyId != id || mutable.value != TrialStage.EnterCode) return false
        val fresh = active(attempt)
        finish(attempt, if (fresh) stage else TrialStage.PairFailed)
        return fresh
    }

    @Synchronized fun arm(attempt: Attempt): Boolean {
        if (current !== attempt || attempt.owner == null || now() >= attempt.expires ||
            attempt.armed || attempt.claimed) return false
        attempt.armed = true
        return true
    }

    @Synchronized fun claim(owner: Any): Attempt? {
        val attempt = current ?: return null
        if (attempt.owner !== owner || !attempt.armed || now() >= attempt.expires) return null
        attempt.armed = false
        attempt.claimed = true
        return attempt
    }

    // Only a live, acknowledged connection can outlast the startup deadline.
    // A saved preference still requires a new claim from the current daily recorder.
    @Synchronized fun active(attempt: Attempt): Boolean = current === attempt &&
        (mutable.value == TrialStage.Waiting || mutable.value == TrialStage.Recording || now() < attempt.expires)

    @Synchronized fun ready(attempt: Attempt): Boolean {
        if (!active(attempt) || !attempt.claimed || mutable.value != TrialStage.Connecting) return false
        // The marker belongs to this acknowledged session, never to pairing or a launch attempt.
        if (!onSession(TrialEvent.Ready)) {
            finish(attempt, TrialStage.StartNotSaved)
            return false
        }
        mutable.value = TrialStage.Waiting
        return true
    }

    @Synchronized fun startCall(attempt: Attempt): Boolean {
        if (current !== attempt || mutable.value != TrialStage.Waiting) return false
        mutable.value = TrialStage.Recording
        return true
    }

    @Synchronized fun endCall(attempt: Attempt, levels: CallLevels): Boolean {
        if (current !== attempt || mutable.value != TrialStage.Recording) return false
        result.value = levels
        mutable.value = TrialStage.Waiting
        return true
    }

    @Synchronized fun report(stage: TrialStage) {
        if (current == null) mutable.value = stage
    }

    /** An already reviewed pairing notice should not reopen on every visit to Settings. */
    @Synchronized fun dismissPairingResult(stage: TrialStage) {
        if (current == null && stage in setOf(TrialStage.Paired, TrialStage.PairFailed,
                TrialStage.PairPortNeeded, TrialStage.ManualPair)) {
            mutable.compareAndSet(stage, TrialStage.Idle)
        }
    }

    fun finish(attempt: Attempt, stage: TrialStage, onlyBeforeClaim: Boolean = false): Boolean {
        synchronized(this) {
            if (current !== attempt || onlyBeforeClaim && attempt.claimed) return false
            val live = mutable.value == TrialStage.Waiting || mutable.value == TrialStage.Recording
            current = null
            result.value = null
            if (live) onSession(if (stage == TrialStage.Idle) TrialEvent.Stopped else TrialEvent.Interrupted)
            mutable.value = if (!live && stage == TrialStage.Interrupted) TrialStage.ConnectionFailed else stage
        }
        attempt.close()
        return true
    }

    fun cancel(owner: Any? = null) {
        val attempt = synchronized(this) { current } ?: return
        if (owner == null || owner === attempt.owner) {
            finish(attempt, TrialStage.Idle)
        }
    }

    fun stopRecording(interrupted: Boolean = false) {
        val attempt = synchronized(this) { current?.takeIf { it.owner != null } } ?: return
        val live = mutable.value == TrialStage.Waiting || mutable.value == TrialStage.Recording
        finish(attempt, if (interrupted && live) TrialStage.Interrupted else TrialStage.Idle)
    }

    /** A deliberate stop has already retired its attempt. A late disconnect cannot retire a new one. */
    fun disconnected(owner: Any) {
        val attempt = synchronized(this) { current?.takeIf { it.owner === owner } } ?: return
        finish(attempt, TrialStage.Interrupted)
    }
}

private const val CONNECTION_TIMEOUT = 22_000L
internal const val CODE_TIMEOUT = 3 * 60_000L

/** Pairing is separate from opting in. Every reconnect repeats the local handshake. */
internal object PhoneTrial {
    val window = TrialWindow(onSession = CallTrial::session)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private fun prefs(context: Context) = context.getSharedPreferences("local_call_trial", Context.MODE_PRIVATE)
    fun paired(context: Context) = prefs(context).getBoolean("paired", false)

    private fun start(owner: Any?, apps: List<CallApp> = emptyList(), result: (TrialStage) -> Unit = {},
        block: (TrialWindow.Attempt, LocalTrialLink) -> TrialStage?): Job? {
        val link = LocalTrialLink()
        val attempt = window.begin(owner, apps = apps) { scope.launch { runCatching { link.close() } } }
            ?: run { link.close(); return null }
        fun finish(stage: TrialStage) {
            if (window.finish(attempt, stage, onlyBeforeClaim = true)) result(stage)
        }
        val failed = if (owner == null) TrialStage.PairFailed else TrialStage.ConnectionFailed
        val timeout = scope.launch {
            delay(CONNECTION_TIMEOUT)
            finish(failed)
        }
        return scope.launch {
            val stage = try { link.use { block(attempt, it) } } catch (_: Exception) { failed }
            if (stage != null) {
                finish(stage)
                timeout.cancel()
            }
            // Successful launch can precede Binder handoff. Keep the startup timeout
            // until that handoff, even though the network socket has already closed.
        }
    }

    @RequiresApi(34)
    fun requestCode(context: Context, withPort: Boolean = false): Boolean {
        val notice = PairingNotice(context.applicationContext, withPort)
        val attempt = window.begin(null, replyId = notice.id, withPort = withPort, close = notice::dismiss) ?: return false
        if (!runCatching { notice.show() }.getOrDefault(false)) {
            window.finish(attempt, if (withPort) TrialStage.PairPortNeeded else TrialStage.ManualPair)
            return false
        }
        scope.launch {
            delay(CODE_TIMEOUT)
            window.finish(attempt, TrialStage.PairFailed)
        }
        return true
    }

    @RequiresApi(34)
    fun pair(context: Context, port: Int?, code: String, fromNotice: Boolean = false): Job? {
        val app = context.applicationContext
        return start(null, result = { result ->
            if (fromNotice) {
                // Discovery failed while the code dialog is still open. Ask once for both fields
                // there, without retaining the first code or asking the user to split the screen.
                if (result == TrialStage.PairPortNeeded && localWifiConnected(app) && requestCode(app, withPort = true))
                    return@start
                showPairingResult(app, result)
            }
        }) { attempt, link ->
            val pairingPort = port ?: runCatching { localDebugPort(app, pairing = true) }.getOrNull()
                ?: return@start TrialStage.PairPortNeeded
            if (!window.active(attempt)) return@start TrialStage.PairFailed
            val bytes = code.toByteArray(Charsets.US_ASCII)
            try {
                link.pair(pairingPort, bytes, TrialIdentity.forPairing())
                if (window.active(attempt)) prefs(app).edit { putBoolean("paired", true) }
                TrialStage.Paired
            } finally { bytes.fill(0) }
        }
    }

    @RequiresApi(34)
    fun enable(context: Context, manualPort: Int?, apps: List<CallApp>) {
        val app = context.applicationContext
        if (!paired(app)) return window.report(TrialStage.PairFailed)
        val owner = CallTrialProvider.accept ?: return window.report(TrialStage.RecorderNeeded)
        CallTrial.requirements(app, apps)?.let { return window.report(it) }
        start(owner, apps) { attempt, link ->
            val identity = TrialIdentity.load() ?: return@start TrialStage.PairFailed
            val port = manualPort ?: runCatching { localDebugPort(app) }.getOrNull()
                ?: return@start TrialStage.PortNeeded
            if (!window.active(attempt) || CallTrialProvider.accept !== owner)
                return@start TrialStage.ConnectionFailed
            link.runTrial(port, identity, app.applicationInfo.sourceDir) {
                CallTrialProvider.accept === owner && window.arm(attempt)
            }
            null
        }
    }
}
