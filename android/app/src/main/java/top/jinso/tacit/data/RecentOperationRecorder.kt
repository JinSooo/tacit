package top.jinso.tacit.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicLong

/** Recording and UI producers never open the Vault or wait for its writer. */
internal class RecentOperationRecorder(
    private val destination: () -> SyncDestination?,
    private val write: (RecentOperation, SyncDestination?, Long?) -> Unit,
    private val read: (Long, Long?) -> RecentOperationsSnapshot,
    private val now: () -> Long = System::currentTimeMillis,
    capacity: Int = 256,
) {
    private sealed interface Work {
        data class Observe(val at: Long, val value: RecentObservation, val destination: SyncDestination?) : Work
        data class Preview(val result: CompletableDeferred<RecentOperationsSnapshot>) : Work
    }

    private val queue = Channel<Work>(capacity)
    private val missingAt = AtomicLong(NO_GAP)

    init {
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            for (work in queue) {
                val gap = missingAt.get()
                when (work) {
                    is Work.Observe -> {
                        try {
                            write(RecentOperation(work.at, work.value), work.destination, gap.takeUnless { it == NO_GAP })
                            missingAt.compareAndSet(gap, NO_GAP)
                        } catch (_: Exception) {
                            markGap(work.at)
                        }
                    }
                    is Work.Preview -> {
                        val at = now()
                        val snapshot = try {
                            read(at, gap.takeUnless { it == NO_GAP }).also { missingAt.compareAndSet(gap, NO_GAP) }
                        } catch (_: Exception) {
                            markGap(at)
                            RecentOperationsSnapshot(at, emptyList(), at)
                        }
                        val pending = missingAt.get().takeUnless { it == NO_GAP }
                        work.result.complete(snapshot.copy(gapAt = listOfNotNull(snapshot.gapAt, pending).maxOrNull()))
                    }
                }
            }
        }
    }

    fun record(value: RecentObservation, pairing: SyncDestination? = destination()) {
        val at = now()
        if (queue.trySend(Work.Observe(at, value, pairing)).isFailure) markGap(at)
    }

    suspend fun preview(): RecentOperationsSnapshot {
        val result = CompletableDeferred<RecentOperationsSnapshot>()
        queue.send(Work.Preview(result))
        return result.await()
    }

    private fun markGap(at: Long) { missingAt.accumulateAndGet(at, ::maxOf) }

    private companion object { const val NO_GAP = Long.MIN_VALUE }
}
