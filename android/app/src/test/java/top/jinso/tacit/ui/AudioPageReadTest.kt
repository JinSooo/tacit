package top.jinso.tacit.ui

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class AudioPageReadTest {
    @Test fun oneInitialReadThenEitherIndexCanRefreshIt() = runBlocking {
        val audio = MutableStateFlow(17L)
        val text = MutableStateFlow(42L)
        val reads = Channel<Pair<Long, Long>>(Channel.UNLIMITED)
        withTimeout(5_000L) {
            val job = async {
                recordingPageChanges(audio, text).take(3).collect { reads.send(audio.value to text.value) }
            }
            assertEquals(17L to 42L, reads.receive())
            audio.value++
            assertEquals(18L to 42L, reads.receive())
            text.value++
            assertEquals(18L to 43L, reads.receive())
            job.await()
        }
    }

    @Test fun eventuallyDisplaysRecordsWithoutAnotherChangeNotification() = runBlocking {
        val waits = mutableListOf<Long>()
        var failures = 0
        val result = retryAudioPageRead(onFailure = { failures++ }, wait = { waits += it }) {
            if (failures < 7) throw IOException("Test: database unavailable")
            listOf("虚构录音")
        }
        assertEquals(listOf("虚构录音"), result)
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L), waits)
    }

    @Test fun leavingThePageCancelsReadWithoutReportingAFailure() {
        assertThrows(CancellationException::class.java) {
            runBlocking {
                retryAudioPageRead(
                    onFailure = { fail("Cancellation appeared as a load failure") },
                    wait = { fail("Cancelled read waited to retry") },
                ) {
                    throw CancellationException()
                }
            }
        }
    }

    @Test fun pressingRetryWakesTheReadWithoutWaitingForAutomaticBackoff() = runBlocking {
        val retry = AudioPageReadRetry()
        var failures = 0
        val pending = async(start = CoroutineStart.UNDISPATCHED) {
            retryAudioPageRead(onFailure = { failures++ }, wait = { retry.await(60_000L) }) {
                if (failures == 0) throw IOException("Test: database unavailable")
                listOf("虚构录音")
            }
        }

        assertEquals(1, failures)
        assertFalse(pending.isCompleted)
        retry.request()
        assertEquals(listOf("虚构录音"), withTimeout(3_000L) { pending.await() })
    }
}
