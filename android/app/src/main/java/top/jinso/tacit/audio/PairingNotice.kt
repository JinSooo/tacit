package top.jinso.tacit.audio

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.annotation.RequiresApi
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLocale

private const val CHANNEL = "tacit.calltrial.pair"
private const val NOTICE = 704
internal const val PAIR_REPLY = "tacit.pair.local"
private const val DISMISS = "tacit.pair.dismiss"
private const val REPLY_WITH_PORT = "tacit.pair.withPort"
internal const val REVIEW_PAIRING = "top.jinso.tacit.REVIEW_CALL_PAIRING"

// Opening either notification only navigates to settings. It cannot submit a
// code, replace the pending request, or turn on recording.
private fun reviewPairing(app: Context) = PendingIntent.getActivity(app, NOTICE, Intent(app, MainActivity::class.java)
    .setAction(REVIEW_PAIRING)
    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
    PendingIntent.FLAG_IMMUTABLE)

/** Only the system inline reply needs a mutable PendingIntent. Its destination,
 * action and single-use request id are fixed before it leaves the app. */
@RequiresApi(34)
internal class PairingNotice(private val app: Context, private val withPort: Boolean = false) {
    val id = UUID.randomUUID().toString()
    private val manager = app.getSystemService(NotificationManager::class.java)

    private fun action(name: String, flag: Int) = PendingIntent.getBroadcast(app, NOTICE,
        Intent(app, PairingReply::class.java).setIdentifier(id).setAction(name),
        PendingIntent.FLAG_ONE_SHOT or flag)

    private val reply by lazy { action(if (withPort) REPLY_WITH_PORT else PAIR_REPLY, PendingIntent.FLAG_MUTABLE) }
    private val dismiss by lazy { action(DISMISS, PendingIntent.FLAG_IMMUTABLE) }

    fun show(): Boolean {
        if (!manager.areNotificationsEnabled()) return false
        manager.cancel(NOTICE)
        val notification = build()
        if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return false
        manager.notify(id, NOTICE, notification)
        return true
    }

    internal fun build(): Notification {
        val strings = AppLocale.strings(app)
        val title = strings.text(R.string.trial_notice_title)
        val text = strings.text(if (withPort) R.string.trial_notice_port_text else R.string.trial_notice_text)
        val label = strings.text(if (withPort) R.string.trial_code_with_port else R.string.trial_code)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_DEFAULT))
        val input = RemoteInput.Builder(PAIR_REPLY).setLabel(label).build()
        val enter = Notification.Action.Builder(null, label, reply).addRemoteInput(input)
            .setSemanticAction(Notification.Action.SEMANTIC_ACTION_REPLY)
            .setAllowGeneratedReplies(false).setAuthenticationRequired(true).build()
        return Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_stat_tacit)
            .setContentTitle(title).setContentText(text).setStyle(Notification.BigTextStyle().bigText(text))
            .setVisibility(Notification.VISIBILITY_SECRET).setLocalOnly(true)
            .setAllowSystemGeneratedContextualActions(false).setTimeoutAfter(CODE_TIMEOUT)
            .setContentIntent(reviewPairing(app)).setDeleteIntent(dismiss).addAction(enter).build()
    }

    fun dismiss() {
        reply.cancel()
        dismiss.cancel()
        manager.cancel(id, NOTICE)
    }
}

// Keep the reply out of the replacement notification. Tapping a result can only
// return to Tacit, never confirm or launch a call.
@RequiresApi(34)
internal fun showPairingResult(app: Context, stage: TrialStage) {
    val status = when (stage) {
        TrialStage.Paired -> R.string.trial_paired
        TrialStage.PairPortNeeded -> R.string.trial_pair_port_needed
        else -> R.string.trial_pair_failed
    }
    runCatching {
        val manager = app.getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled() || PhoneTrial.window.state.value != stage) return
        val strings = AppLocale.strings(app)
        manager.notify(NOTICE, Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_stat_tacit)
            .setContentTitle(strings.text(R.string.trial_notice_title)).setContentText(strings.text(status))
            .setContentIntent(reviewPairing(app)).setVisibility(Notification.VISIBILITY_SECRET).setLocalOnly(true)
            .setAllowSystemGeneratedContextualActions(false).setTimeoutAfter(30_000).setAutoCancel(true).build())
    }
}

internal fun pairingCode(value: CharSequence?): String? =
    value?.toString()?.trim()?.takeIf { it.length == 6 && it.all { c -> c in '0'..'9' } }

internal fun pairingPortAndCode(value: CharSequence?): Pair<Int, String>? {
    if (value == null || value.length !in 11..28) return null
    val parts = value.toString().trim().split(Regex("[ \\t]+"), limit = 2)
    if (parts.size != 2 || parts[0].length !in 4..5 || parts[0].any { it !in '0'..'9' }) return null
    val port = parts[0].toInt().takeIf { it in 1024..65535 } ?: return null
    return port to (pairingCode(parts[1]) ?: return null)
}

/** No clipboard, saved instance state, notification history managed by this app,
 * or broadcast to another package. A reply never grants consent for a call. */
class PairingReply : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Build.VERSION.SDK_INT < 34) return
        val id = intent.identifier ?: return
        if (intent.action == DISMISS) {
            PhoneTrial.window.takeReply(id, TrialStage.Idle)
            return
        }
        val withPort = intent.action == REPLY_WITH_PORT
        if (!withPort && intent.action != PAIR_REPLY) return
        val unlocked = !context.getSystemService(KeyguardManager::class.java).isDeviceLocked
        val reply = if (unlocked) RemoteInput.getResultsFromIntent(intent)?.getCharSequence(PAIR_REPLY) else null
        val manual = if (withPort) pairingPortAndCode(reply) else null
        val code = if (withPort) manual?.second else pairingCode(reply)
        val status = if (code != null) TrialStage.Pairing else TrialStage.PairFailed
        if (!PhoneTrial.window.takeReply(id, status)) return
        if (code == null) return showPairingResult(context, TrialStage.PairFailed)
        val request = PhoneTrial.pair(context, manual?.first, code, fromNotice = true) ?: return
        // Android may otherwise reclaim a background app while Settings is on top.
        val response = goAsync()
        CoroutineScope(Dispatchers.Default).launch {
            try { withTimeoutOrNull(8_000) { request.join() } }
            finally { response.finish() }
        }
    }
}
