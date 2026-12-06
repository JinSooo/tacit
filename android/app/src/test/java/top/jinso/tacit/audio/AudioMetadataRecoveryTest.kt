package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.security.InvalidKeyException

class AudioMetadataRecoveryTest {
    @Test fun damagedMetadataDoesNotHideOtherClipsOrMakeTheirAudioOrphaned() {
        val directory = File("synthetic-audio")
        val good = "00000000-0000-0000-0000-000000000001"
        val malformed = "00000000-0000-0000-0000-000000000002"
        val unreadable = "00000000-0000-0000-0000-000000000003"
        val orphan = "00000000-0000-0000-0000-000000000004"
        val files = arrayOf("$malformed$META", "$unreadable$META.bak", "$good$META.bak",
            "$malformed.pcm.enc", "$unreadable.pcm.enc", "$good.pcm.enc", "$orphan.pcm.enc")
            .map { File(directory, it) }.toTypedArray()
        val reported = mutableListOf<String>()
        val clips = readAudioItems(files, META, { file ->
            when (file.name) {
                "$unreadable$META" -> throw CorruptAudioFile()
                "$malformed$META" -> JSONObject().put("id", malformed).toString().toByteArray()
                "$good$META" -> JSONObject().put("id", good).put("start", 123L).put("samples", 16000)
                    .put("analyzed", false).put("utterances", JSONArray()).toString().toByteArray()
                else -> error("Unexpected file")
            }
        }) { id, _ -> reported += id }

        assertEquals(listOf(good), clips.map { it.audioClipId() })
        assertEquals(listOf(malformed, unreadable), reported)
        assertEquals(listOf("$orphan.pcm.enc"), unindexedAudioFiles(files, setOf(good)).map { it.name })
    }

    @Test fun sharedKeyFailureAbortsLoadInsteadOfMakingEveryClipLookDamaged() {
        val files = arrayOf(File("synthetic-audio", "00000000-0000-0000-0000-000000000001$META"))
        assertThrows(InvalidKeyException::class.java) {
            readAudioItems(files, META, { throw InvalidKeyException() }) { _, _ -> fail("Shared key failure is not item corruption") }
        }
    }
}
