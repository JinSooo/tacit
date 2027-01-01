package top.jinso.tacit.ui

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.media.*
import java.nio.file.Files
import javax.crypto.spec.SecretKeySpec

@RunWith(AndroidJUnit4::class)
class MediaPlaybackDeviceTest {
    @Test fun reopeningAndRetryingTheNativePlayerKeepThePausedPosition() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val app = runner.targetContext
        val dir = Files.createTempDirectory(app.cacheDir.toPath(), "synthetic-playback").toFile()
        try {
            val files = MediaLibrary(dir, { SecretKeySpec(ByteArray(32), "AES") }, {})
            val saved = runner.context.assets.open("fixtures/media-silent.mp4").use {
                files.save(MediaBatch("", "", false), 0, MediaSelection("movie.mp4", "video/mp4"), it)
            } as SaveMedia.Saved
            val session = MediaSession(MediaTarget(saved.item.id))
            runBlocking(Dispatchers.Main) {
                // Prepare a new platform decoder on every attachment. No audio
                // focus, playback, activity or user's media library is needed.
                for ((index, expected) in listOf(0L, 2000L, 3000L).withIndex()) {
                    val player = MediaPlayback(saved.item, session)
                    val connected = launch { player.connect(app, files::open) }
                    try {
                        withTimeout(10_000) { while (!player.prepared && !player.failed) delay(10) }
                        assertFalse(player.failed)
                        assertEquals(4000L, player.duration)
                        assertFalse(player.playing)
                        assertEquals(expected, player.position)
                        if (index == 0) player.seek(2000)
                        if (index == 1) { player.seek(3000); player.fail() }
                    } finally { connected.cancelAndJoin() }
                }
            }
        } finally { dir.deleteRecursively() }
    }
}
