package top.jinso.tacit.sync

import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.SyncObservation

// An unreachable computer or a dropped connection is queued and retried, and the phone already says so.
// Only failures the user might act on are logged as failed, each with a report button.
internal fun syncObservation(error: Exception?): SyncObservation = when {
    error == null -> SyncObservation.SUCCEEDED
    error is DeviceRemoved -> SyncObservation.REVOKED
    error is RelayWaiting -> SyncObservation.WAITING
    // A mailbox that rejects the request or is full needs attention; a mailbox that is down does not.
    error is RelayStatus -> if (error.status in 500..599 && error.status != 507) SyncObservation.WAITING else SyncObservation.FAILED
    syncError(error) == SyncError.QUEUED -> SyncObservation.WAITING
    else -> SyncObservation.FAILED
}

/** Multiple attempts can wait on the same mailbox round. Each terminal result closes that round. */
internal class SyncObservations(private val record: (SyncObservation, SyncDestination) -> Unit) {
    private var delayed: Pair<SyncDestination, SyncObservation>? = null

    fun result(destination: SyncDestination, observation: SyncObservation) {
        if (observation == SyncObservation.WAITING || observation == SyncObservation.SKIPPED) {
            val previous = delayed
            if (previous?.first == destination &&
                (previous.second == observation || previous.second == SyncObservation.WAITING)) return
            delayed = destination to observation
        } else delayed = null
        record(observation, destination)
    }
}
