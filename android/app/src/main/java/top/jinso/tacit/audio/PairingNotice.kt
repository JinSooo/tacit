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

/** Only the system inline reply needs a mutable PendingIntent. Its destination,
 * action and single-use request id are fixed before it leaves the app. */
@RequiresApi(34)
internal class PairingNotice(private val app: Context) {
    val id = UUID.randomUUID().toString()
    private val manager = app.getSystemService(NotificationManager::class.java)

    private fun action(name: String, flag: Int) = PendingIntent.getBroadcast(app, NOTICE,
        Intent(app, PairingReply::class.java).setIdentifier(id).setAction(name),
        PendingIntent.FLAG_ONE_SHOT or flag)

    private val reply by lazy { action(PAIR_REPLY, PendingIntent.FLAG_MUTABLE) }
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
        val text = strings.text(R.string.trial_notice_text)
        val label = strings.text(R.string.trial_code)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_DEFAULT))
        val input = RemoteInput.Builder(PAIR_REPLY).setLabel(label).build()
        val enter = Notification.Action.Builder(null, label, reply).addRemoteInput(input)
            .setAllowGeneratedReplies(false).setAuthenticationRequired(true).build()
        return Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_stat_tacit)
            .setContentTitle(title).setContentText(text).setStyle(Notification.BigTextStyle().bigText(text))
            .setVisibility(Notification.VISIBILITY_SECRET).setLocalOnly(true)
            .setAllowSystemGeneratedContextualActions(false).setTimeoutAfter(CODE_TIMEOUT)
            .setDeleteIntent(dismiss).addAction(enter).build()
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
        val open = PendingIntent.getActivity(app, NOTICE, Intent(app, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE)
        manager.notify(NOTICE, Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_stat_tacit)
            .setContentTitle(strings.text(R.string.trial_notice_title)).setContentText(strings.text(status))
            .setContentIntent(open).setVisibility(Notification.VISIBILITY_SECRET).setLocalOnly(true)
            .setAllowSystemGeneratedContextualActions(false).setTimeoutAfter(30_000).setAutoCancel(true).build())
    }
}

internal fun pairingCode(value: CharSequence?): String? =
    value?.toString()?.trim()?.takeIf { it.length == 6 && it.all { c -> c in '0'..'9' } }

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
        if (intent.action != PAIR_REPLY) return
        val unlocked = !context.getSystemService(KeyguardManager::class.java).isDeviceLocked
        val code = if (unlocked) pairingCode(RemoteInput.getResultsFromIntent(intent)?.getCharSequence(PAIR_REPLY))
            else null
        val status = if (code != null) TrialStage.Pairing else TrialStage.PairFailed
        if (!PhoneTrial.window.takeReply(id, status)) return
        if (code == null) return showPairingResult(context, TrialStage.PairFailed)
        val request = PhoneTrial.pair(context, null, code) ?: return
        // Android may otherwise reclaim a background app while Settings is on top.
        val response = goAsync()
        CoroutineScope(Dispatchers.Default).launch {
            try { withTimeoutOrNull(8_000) { request.join() } }
            finally { response.finish() }
        }
    }
}
