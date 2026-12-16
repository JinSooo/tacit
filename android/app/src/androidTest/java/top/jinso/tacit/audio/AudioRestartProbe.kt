package top.jinso.tacit.audio

import android.content.ContextWrapper
import android.os.Build
import android.os.Bundle
import android.os.Process
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.Vault
import java.io.File
import java.io.IOException

/**
 * Opt in on a disposable emulator with -e class top.jinso.tacit.audio.AudioRestartProbe,
 * -e fixtureId <32 fresh lowercase hex digits> and -e audioRestart checkpoint.
 * Stop that process externally only after AUDIO_RESTART_READY. Run again with the same
 * fixtureId and -e audioRestart recover. Only the second run can pass the experiment.
 */
@RunWith(AndroidJUnit4::class)
class AudioRestartProbe {
    @Test fun resumePublicationAndBacklogInANewProcess() {
        val args = InstrumentationRegistry.getArguments()
        val phase = args.getString("audioRestart") ?: return // Normal device runs never enter the probe.
        check(BuildConfig.DEBUG && Build.HARDWARE in setOf("ranchu", "goldfish") && Build.VERSION.SDK_INT == 35)
        require(args.getString("class") == javaClass.name && phase in setOf("checkpoint", "recover"))
        val id = requireNotNull(args.getString("fixtureId"))
        require(Regex("[0-9a-f]{32}").matches(id))
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "audio-restart-$id"
        val dir = File(base.noBackupFilesDir, name)
        val ready = File(dir, "ready")
        if (phase == "checkpoint") {
            check(dir.mkdir()) // Never reuse an existing sandbox.
        } else {
            check(dir.canonicalFile == File(base.noBackupFilesDir.canonicalFile, name))
            check(ready.readText().toInt() != Process.myPid()) { "The original process is still running" }
        }
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir
            override fun getSharedPreferences(key: String, mode: Int) = base.getSharedPreferences("$name-$key", mode)
        }
        val prefs = Preferences(context)
        val vault = Vault(context, prefs)
        try {
            val store = EncryptedAudioStore(context)
            if (phase == "checkpoint") interruptAfterCommit(prefs, store, vault, ready)
            recover(prefs, store, vault)
            val reopened = EncryptedAudioStore(context)
            val speech = SyntheticSpeech()
            AudioProcessor(reopened, Any(), speech).drain({ prefs.enabled(AUDIO_SOURCE) }) {
                error("A completed recording must not be published again")
            }
            check(speech.recognized.isEmpty())
            val transcripts = reopened.transcripts()
            assertEquals(CLIPS, transcripts.size)
            assertEquals(CLIPS, vault.count().toInt())
            assertEquals(reopened.clips().map { it.audioClipId() }.toSet(),
                transcripts.map { it.getString("clipId") }.toSet())
            check(transcripts.all { vault.hasLocalAudioTranscript(it.getString("clipId"), it.getString("recordId")) })
            check(reopened.clips().all { it.audioStage() == AudioStage.PUBLISHED })
            report("AUDIO_RESTART_RECOVERED")
        } finally {
            vault.close()
            base.deleteSharedPreferences("$name-${Preferences.FILE}")
            check(dir.deleteRecursively())
        }
    }

    private fun interruptAfterCommit(prefs: Preferences, store: EncryptedAudioStore, vault: Vault, ready: File): Nothing {
        prefs.setEnabled(AUDIO_SOURCE, true)
        val start = System.currentTimeMillis() - 180_000L
        repeat(CLIPS - 1) { n ->
            store.add(ShortArray(SAMPLE_RATE * 21) { (n + 1).toShort() }, start + n * 30_000L,
                initialStage = AudioStage.QUEUE)
        }
        val speech = SyntheticSpeech()
        val pending = PendingAudioWrites()
        val processor = AudioProcessor(store, Any(), speech, pendingWrites = pending)
        val allowed = { prefs.enabled(AUDIO_SOURCE) }
        processor.drain(allowed) { error("No voice confirmed") }
        AudioLedger(store).markMe(store.speakers().single().getString("id"))
        val outage = IOException("Synthetic publication outage")
        try {
            processor.drain(allowed) { throw outage }
            error("Expected to reach publication")
        } catch (failure: IOException) {
            check(failure === outage)
        }
        check(store.clips().first().audioStage() == AudioStage.RETRY)
        // A new recording arrives while the worker is draining the older three. Its scheduled
        // turn will never run: only an early write between attempts can survive this stop.
        val queued = ArrayDeque<Runnable>()
        val lastStart = start + (CLIPS - 1) * 30_000L
        pending.enqueue({ queued.addLast(it) }, "fixture", lastStart, 1, {}) {
            check(allowed())
            store.add(ShortArray(SAMPLE_RATE * 21) { CLIPS.toShort() }, lastStart,
                initialStage = AudioStage.QUEUE)
        }
        assertEquals(CLIPS - 1, store.clips().size)
        processor.drain(allowed) { publication ->
            assertEquals(1, queued.size)
            assertEquals(CLIPS, store.clips().size)
            val record = vault.publish(publication)
            check(vault.hasLocalAudioTranscript(publication.clipId, record))
            check(store.transcripts().isEmpty())
            assertEquals(listOf(1), speech.recognized)
            // Hold the gap between the database commit and AudioLedger.persistTranscript.
            prefs.setEnabled(AUDIO_SOURCE, false)
            ready.writeText(Process.myPid().toString())
            report("AUDIO_RESTART_READY")
            Thread.sleep(120_000)
            error("No external process stop before the checkpoint timeout")
        }
        error("The interrupted drain must never return")
    }

    private fun recover(prefs: Preferences, store: EncryptedAudioStore, vault: Vault) {
        val clips = store.clips()
        assertEquals(CLIPS, clips.size)
        val first = clips.first()
        val record = vault.audioRecordRefs().keys.single()
        check(vault.hasLocalAudioTranscript(first.audioClipId(), record))
        check(first.getBoolean("textPrepared") && clips.all { it.audioStage() == AudioStage.QUEUE })
        check(AudioStage.INTERRUPTED in first.audioDurations(System.currentTimeMillis()))
        val speech = SyntheticSpeech()
        val processor = AudioProcessor(store, Any(), speech)
        val allowed = { prefs.enabled(AUDIO_SOURCE) }
        check(!allowed())
        processor.drain(allowed) { error("The recording source is disabled") }
        check(speech.recognized.isEmpty() && store.transcripts().isEmpty())
        assertEquals(1L, vault.count())

        prefs.setEnabled(AUDIO_SOURCE, true)
        processor.drain(allowed) { publication -> vault.publish(publication) }
        assertEquals((2..CLIPS).toList(), speech.recognized)
        check(vault.hasLocalAudioTranscript(first.audioClipId(), record))
    }

    private fun Vault.publish(p: AudioPublication) = checkNotNull(ingest(
        Draft(source = AUDIO_SOURCE, title = STORED_CONVERSATION_TITLE, body = p.body, start = p.start,
            end = p.end, sourceRef = "audio:${p.clipId}", method = "asr", conversationScene = p.conversationScene),
        offset = p.offset))

    // This is progress. Only AndroidJUnitRunner reports the test outcome to verify-device.py.
    private fun report(label: String) = InstrumentationRegistry.getInstrumentation()
        .sendStatus(1, Bundle().apply { putInt(label, Process.myPid()) })

    private class SyntheticSpeech : SpeechEngine {
        val recognized = mutableListOf<Int>()
        override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm, floatArrayOf(0f, 1f)))
        override fun transcribe(samples: FloatArray): String {
            val n = (samples.first() * 32768f).toInt()
            recognized += n
            return "合成样品第${n}段"
        }
    }

    private companion object { const val CLIPS = 4 }
}
