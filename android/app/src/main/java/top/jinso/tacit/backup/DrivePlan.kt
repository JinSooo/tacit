package top.jinso.tacit.backup

import java.util.concurrent.TimeUnit
import org.json.JSONObject
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.core.requireLong

internal enum class DriveState {
    WAITING, WRITTEN, RECONFIRM, FULL, FOLDER, UNCONFIRMED, AUDIO, CHANGED, LOCAL,
}

// Only the SQLCipher vault serializes this plan. In particular it is neither
// a phone_backup report nor part of the mutable connection or a WorkRequest.
internal data class DrivePlan(
    val target: DriveTarget, val key: String, val state: DriveState = DriveState.WAITING,
    val last: Long = 0, val attempted: Long = 0,
) {
    val enabled get() = state != DriveState.RECONFIRM

    fun due(now: Long): Boolean {
        if (!enabled) return false
        val interval = when (state) {
            DriveState.WRITTEN -> TimeUnit.DAYS.toMillis(1)
            DriveState.WAITING -> TimeUnit.MINUTES.toMillis(5)
            else -> TimeUnit.HOURS.toMillis(1)
        }
        return attempted == 0L || now < attempted || now - attempted >= interval
    }

    fun requested(at: Long = 0) = if (enabled) copy(state = DriveState.WAITING, attempted = at) else this

    fun failed(error: Exception) = copy(state = when (error) {
        is DriveFailure -> error.state
        is PhoneArchiveChanged -> DriveState.CHANGED
        is CloudFailure -> when (error.issue) {
            CloudIssue.AUDIO_CLEANUP -> DriveState.AUDIO
            CloudIssue.CHANGED -> DriveState.CHANGED
            else -> DriveState.LOCAL
        }
        else -> DriveState.LOCAL
    })

    override fun toString() = "DrivePlan($state)"

    fun localJson() = JSONObject().put("hub", target.destination.hub).put("device", target.destination.device)
        .put("slot", target.slot).put("key", key).put("state", state.name)
        .put("last", last).put("attempted", attempted)

    companion object {
        fun read(data: JSONObject) = DrivePlan(
            DriveTarget(SyncDestination(data.getString("hub"), data.getString("device")), data.getString("slot")),
            data.getString("key"), DriveState.valueOf(data.getString("state")), data.requireLong("last"), data.requireLong("attempted"),
        )
    }
}
