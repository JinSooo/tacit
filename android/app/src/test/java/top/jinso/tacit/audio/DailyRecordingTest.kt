package top.jinso.tacit.audio

import android.media.AudioDeviceInfo
import org.junit.Assert.*
import org.junit.Test

class DailyRecordingTest {
    private data class Saved(val pcm: ShortArray, val time: Long, val run: String, val frame: Long)
    private val clips = mutableListOf<Saved>()
    private val finished = mutableListOf<String>()
    private val recorder = DailyAudioBuffer(
        begin = {}, save = { samples, start, run, frame, _ -> clips += Saved(samples.copyOf(), start, run, frame) },
        finished = { finished += it },
    )
    private var now = 10_000L
    private val tenth = ShortArray(SAMPLE_RATE / 10)
    private fun input(tenths: Int, value: Int, checked: Boolean = true) {
        tenth.fill(value.toShort())
        repeat(tenths) {
            now += 100
            recorder.append(tenth, tenth.size, now)
            if (checked && ((it + 1) % 10 == 0 || recorder.full)) recorder.checkpoint()
        }
    }

    @Test fun speakerPlaybackKeepsThePrevious29SecondsAndLeavesARealGap() {
        input(290, 1)
        input(10, 9, checked = false) // speaker starts before a 30 s cut, noticed at the next poll
        recorder.interrupt()
        input(50, 2)
        recorder.finish()
        assertEquals(listOf(10_000L, 40_000L), clips.map { it.time })
        assertEquals(listOf(29, 5).map { it * SAMPLE_RATE }, clips.map { it.pcm.size })
        assertTrue(clips[0].pcm.all { it == 1.toShort() } && clips[1].pcm.all { it == 2.toShort() })
        assertNotEquals(clips[0].run, clips[1].run)
        assertEquals(clips.map { it.run }, finished)
    }

    @Test fun remotePurgeAndRecentDeletionAlsoStopDelayedWritesWithoutMutingTheNextRecording() {
        val pending = PendingAudioWrites()
        val saves = mutableListOf<Runnable>()
        val kept = mutableListOf<Long>()
        for (at in listOf(0L, 30_000L, 60_000L, 90_000L, 120_000L)) {
            pending.enqueue({ saves.add(it) }, "fixture", at, 0, {}) {
                if (!pending.isForgotten(at, at + 30_000)) kept += at
            }
        }
        pending.forget(Long.MIN_VALUE, 55_000) // a computer cleared the originals during the second block
        pending.forget(91_000, 120_000) // then the phone deleted a different period
        pending.forget(Long.MIN_VALUE, 10_000) // replaying an older command must not undo either one
        saves.forEach { it.run() }
        assertEquals(listOf(60_000L, 120_000L), kept)
    }

    @Test fun systemMuteAndResumeCannotSilentlyJoinAnUtteranceOrResurrectAnUncertainBlock() {
        input(120, 3)
        input(2, 9, checked = false)
        recorder.interrupt()
        recorder.interrupt()
        now += 2_000
        input(7, 4)
        recorder.finish()
        assertEquals(listOf(12 * SAMPLE_RATE, 7 * SAMPLE_RATE / 10), clips.map { it.pcm.size })
        assertTrue(clips.none { 9.toShort() in it.pcm })
        assertEquals(listOf(0L, 0L), clips.map { it.frame })
    }

    @Test fun validStopKeepsShortTailOfFullFileAndDiscardDoesNotFlush() {
        input(302, 4)
        recorder.finish()
        input(220, 8)
        recorder.discard()
        recorder.finish()
        assertEquals(listOf(30 * SAMPLE_RATE, SAMPLE_RATE / 5), clips.map { it.pcm.size })
        assertEquals(listOf(0L, 30L * SAMPLE_RATE), clips.map { it.frame })
        assertEquals(clips.first().run, clips.last().run)
        assertEquals(2, finished.size)
    }

    @Test fun routeWinsOverConnectedDevicesAndMixedRoutesCannotHideASpeaker() {
        val speaker = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        val buds = AudioDeviceInfo.TYPE_BLE_HEADSET
        val connected = listOf(speaker, buds)
        assertTrue(AudioPolicy.speakerPlayback(true, connected, routed = listOf(speaker)))
        assertFalse(AudioPolicy.speakerPlayback(true, listOf(speaker), routed = listOf(buds)))
        assertTrue(AudioPolicy.speakerPlayback(true, connected, routed = listOf(buds, speaker)))
        assertTrue(AudioPolicy.speakerPlayback(true, listOf(AudioDeviceInfo.TYPE_BLE_SPEAKER)))
        assertFalse(AudioPolicy.speakerPlayback(false, connected, routed = listOf(speaker)))
    }
}
