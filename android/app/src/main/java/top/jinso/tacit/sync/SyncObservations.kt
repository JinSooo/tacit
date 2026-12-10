package top.jinso.tacit.sync

import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.SyncObservation

internal fun syncObservation(error: Exception?): SyncObservation = when (error) {
    null -> SyncObservation.SUCCEEDED
    is DeviceRemoved -> SyncObservation.REVOKED
    is RelayWaiting -> SyncObservation.WAITING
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
