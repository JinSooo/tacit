package top.jinso.tacit.ui

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioStorageUsage
import top.jinso.tacit.audio.AudioPolicy
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class AudioRetentionTest {
    @Test fun keepingForeverDoesNotExpireEvenAnOldClip() {
        val days = checkNotNull(localRetentionDays("30", keepForever = true))
        val year = 365 * 86_400_000L
        assertFalse(AudioPolicy.expired(0L, 2 * year, days))
    }

    @Test fun acceptsTheSameFiniteWindowAsMac() {
        assertEquals(365, localRetentionDays("365", keepForever = false))
        assertNull(localRetentionDays("366", keepForever = false))
        assertNull(localRetentionDays("0", keepForever = false))
        assertEquals(7, localRetentionDays("007", keepForever = false))
    }

    @Test fun allowsCleanupForAVoiceprintEvenWhenThereAreNoClips() {
        assertFalse(AudioStorageUsage(0, false).canClear)
        assertTrue(AudioStorageUsage(0, true).canClear)
        assertTrue(AudioStorageUsage(1, false).canClear)
    }
    @Test fun aHigherDeletionCountRequiresConfirmationAgain() = runBlocking {
        val day = 86_400_000L
        val clips = mutableListOf(day)
        var savedDays = 7
        suspend fun save(days: Int, approved: Int): Int {
            val count = AudioPolicy.shorteningDeletionCount(savedDays, days, 6 * day, clips.asSequence())
            return if (count > approved) count else {
                savedDays = days
                0
            }
        }

        val first = checkNotNull(confirmLocalRetention(3, 0, ::save))
        assertEquals(RetentionConfirmation(3, 1), first)
        assertEquals(7, savedDays)
        clips += 2 * day

        val updated = checkNotNull(confirmLocalRetention(first.days, first.clips, ::save))
        assertEquals(RetentionConfirmation(3, 2), updated)
        assertEquals(7, savedDays)
        assertNull(confirmLocalRetention(updated.days, updated.clips, ::save))
        assertEquals(3, savedDays)
    }

    @Test fun neitherLanguageOffersAComputerControlledRetentionLabel() {
        val parser = DocumentBuilderFactory.newInstance().newDocumentBuilder()
        for ((locale, obsoleteLabel) in listOf("values" to "Follows computer settings", "values-zh" to "跟随电脑")) {
            val strings = parser.parse(File("src/main/res/$locale/strings.xml")).getElementsByTagName("string")
            for (index in 0 until strings.length) {
                val string = strings.item(index)
                assertNotEquals("follows_mac", string.attributes.getNamedItem("name")?.nodeValue)
                assertFalse(string.textContent.contains(obsoleteLabel, ignoreCase = true))
            }
        }
    }
}
