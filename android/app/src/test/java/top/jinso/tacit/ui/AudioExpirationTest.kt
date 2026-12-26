package top.jinso.tacit.ui

import java.io.File
import java.time.LocalDate
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.AudioPolicy
import top.jinso.tacit.audio.AudioState
import top.jinso.tacit.audio.OwnWords
import top.jinso.tacit.audio.UntranscribedInfo
import top.jinso.tacit.audio.UntranscribedInfo.State
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings

class AudioExpirationTest {
    private val date = LocalDate.of(2026, 6, 20)
    private val day = 86_400_000L
    private val midnight = date.toEpochDay() * day
    private val strings = TestStrings(AppLang.ZH)

    @Test fun pendingAudioMatchesTheSharedPhoneWarningWindow() {
        val cases = JSONObject(File("../../schema/fixtures/phone-recording.json").readText())
            .getJSONArray("expirationWarnings")
        for (i in 0 until cases.length()) {
            val row = cases.getJSONObject(i)
            val warning = audioExpirations(emptyMap(), midnight, row.getInt("days"), midnight + row.getLong("ageMs"))
            assertEquals(row.getBoolean("warn"), warning.first != null)
        }
    }

    private fun row(id: String, state: State, start: Long, heard: Long = 0L): AudioConversationRow {
        val scene = AudioConversation(id, start, start + 23_000, listOf(id), emptyList(),
            hasUntranscribedClips = true, untranscribedAudioAvailable = true,
            untranscribedStart = start + 2_000, untranscribedEnd = start + 23_000, untranscribedClipIds = listOf(id),
            untranscribedInfo = UntranscribedInfo(start, heard, state))
        return audioConversationRows(listOf(scene), emptyMap()).single()
    }

    @Test fun deadlineUsesCaptureTimeButTheShortcutOpensTheDayContainingTheSpeech() {
        val part = row("short", State.WAITING, midnight - 1_000, 19_200)
        val days = mapOf(date to listOf(part))
        val due = midnight - 1_000 + 7 * day + 1
        val early = audioExpirations(days, null, 7, due - day - 1)
        assertNull(early.first)
        assertEquals(due - day, early.nextChange)
        val warning = audioExpirations(days, null, 7, due - day)
        assertEquals(ExpiringRecording(midnight + 1_000, due, date), warning.first)
        assertEquals(mapOf("short" to due), warning.deadlines)
        assertEquals(due, warning.nextChange)
        assertFalse(AudioPolicy.expired(midnight - 1_000, due - 1, 7))
        assertTrue(AudioPolicy.expired(midnight - 1_000, due, 7))
        assertEquals(AudioExpirations(null, emptyMap(), null), audioExpirations(days, null, 7, due))
        assertNull(audioExpirations(days, null, 0, due - 1).first)
        assertNull(audioExpirations(days, null, 1, midnight + 1_000).first)
        assertTrue(untranscribedExplanation(true, myVoiceOverview(emptyList(), true),
            part.untranscribedInfo, strings).contains("19 秒"))
        val own = part.untranscribedInfo!!.copy(mySpeechMillis = 800, ownWords = listOf(OwnWords(0, 800, "好的")))
        assertTrue(untranscribedExplanation(true, myVoiceOverview(emptyList(), true), own, strings).contains("只转了你说的 1 秒"))
    }

    @Test fun ambientVoicesStayInTheSheetAndTheEarliestActionableRecordingWins() {
        val ambient = row("ambient", State.WAITING, midnight)
        val unseen = row("failed", State.FAILED, midnight + 2_000)
        val empty = row("empty", State.NO_WORDS, midnight + 5_000)
        val now = midnight + 6 * day + 10_000
        val quiet = audioExpirations(mapOf(date to listOf(ambient)), null, 7, now)
        assertNull(quiet.first)
        assertEquals(setOf("ambient"), quiet.deadlines.keys)
        val warning = audioExpirations(mapOf(date to listOf(empty, ambient, unseen)), null, 7, now)
        assertEquals(unseen.untranscribedStart, warning.first?.start)
        assertEquals(RecordingNotice.Expiring(warning.first!!),
            recordingNotice(AudioState(false, true, null), false, true, false, false, strings, expiring = warning.first))
        val raw = audioExpirations(emptyMap(), midnight, 7, now)
        assertEquals(ExpiringRecording(midnight, midnight + 7 * day + 1, null), raw.first)
        assertNull(audioExpirations(emptyMap(), null, 7, now).first)
    }

    @Test fun aRetentionChangeRecomputesTheWindowAndNeverMasksMissingMicrophoneAccess() {
        val retry = row("pending", State.RETRYING, midnight)
        val rows = mapOf(date to listOf(retry))
        val soon = midnight + day + 1 - 6 * 3_600_000L
        assertNull(audioExpirations(rows, null, 1, soon - 1).first)
        val warning = requireNotNull(audioExpirations(rows, null, 1, soon).first)
        assertEquals(midnight + day + 1, warning.deadline)
        assertEquals(midnight + day + 1, audioExpirations(rows, null, 2, soon).nextChange)
        assertNull(audioExpirations(rows, null, 2, soon).first)
        assertEquals(AudioExpirations(null, emptyMap(), null), audioExpirations(rows, midnight, 0, soon))
        assertTrue(recordingNotice(AudioState(false, true, null), true, false, false, false,
            strings, expiring = warning) is RecordingNotice.Problem)
        assertNull(AudioPolicy.expiresAt(Long.MAX_VALUE - 100, Int.MAX_VALUE))
    }
}
