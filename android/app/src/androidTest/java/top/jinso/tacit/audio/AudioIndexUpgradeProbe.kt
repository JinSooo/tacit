package top.jinso.tacit.audio

import android.os.Bundle
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Reads the app's own audio index after an upgrade from the file layout and reports what it holds; never writes.
 * Run with verify-device.py on a test emulator after installing a new build over an old one.
 */
@RunWith(AndroidJUnit4::class)
class AudioIndexUpgradeProbe {
    @Test fun counts() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val store = EncryptedAudioStore(runner.targetContext)
        val t0 = System.nanoTime()
        val early = store.transcriptsBeforeIndex()?.let(::transcriptConversations)?.size
        val earlyMs = (System.nanoTime() - t0) / 1_000_000
        store.preloadIndex()
        val loadMs = (System.nanoTime() - t0) / 1_000_000 - earlyMs
        val withVectors = store.clips().count { c -> c.getJSONArray("utterances").objects().any { it.has("vector") } }
        val message = "new build (cold process): home list $early scenes in $earlyMs ms, full index load $loadMs ms; db=${store.usesIndexDb()} clips=${store.clips().size} transcripts=${store.transcripts().size} " +
            "conversations=${store.conversations().size} scenes=${transcriptConversations(store.transcripts()).size} " +
            "speakers=${store.speakers().size} clipsWithLineVectors=$withVectors " +
            "legacyFiles=" + java.io.File(runner.targetContext.noBackupFilesDir, "audio").list()!!.count {
                it.startsWith("index.enc") || it.contains(".meta.enc") || it.contains(".speaker.enc")
            }
        Log.i("TacitAudioIndex", message)
        runner.addResults(Bundle().apply { putString("upgrade", message) })
    }
}
