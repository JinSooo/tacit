package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.SamplePlayback
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.PhoneLine
import top.jinso.tacit.backup.PhoneLineBlock
import top.jinso.tacit.backup.PhonePoint
import top.jinso.tacit.backup.PhoneScope
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.ParticipantAlias

class TranscriptBackupPlaybackTest {
    private fun record(id: String, body: String) = HistoryRecord(id, "android.audio", "纸风筝", body, 1000, 2000,
        null, "normal", null, 0)
    private fun line(id: String, index: Int) = PhoneLine("catalog", "epoch",
        PhonePoint("point", 10, 1, PhoneScope.All), "revision", index,
        TranscriptAudio(id, "clip-$id", index + 1, 215, 1376), PhoneLineBlock("clip-$id", 0, 1000, 16000, "block"), null)

    @Test fun mergedParagraphKeepsThePublishedLineInEachDistinctOriginal() {
        val a = record("first", "[00:00:01] 我：嗯。\n[00:00:01] 我：一卷线。")
        val b = record("second", "[00:00:01] 我：同一卷线。")
        val originals = listOf(a, b).map { ConversationTranscript(it, it) }
        val paragraph = readableConversation(originals, emptyMap()).single()
        val next = line(b.id, 0)
        val first = line(a.id, 1)
        val choices = mapOf(a.id to mapOf(0 to line(a.id, 0), 1 to first), b.id to mapOf(0 to next))
        val sources = originals.associateBy { it.record.id }
        assertEquals(mapOf(0 to first, 1 to next), paragraph.backupLines(choices, sources))
        assertEquals(mapOf(0 to first), paragraph.backupLines(choices, sources - b.id))
        assertTrue(paragraph.backupLines(emptyMap(), sources).isEmpty())
        assertTrue(paragraph.backupLines(mapOf(a.id to mapOf(1 to next)), sources).isEmpty())
    }

    @Test fun replacingWordsRevisingTheTranscriptOrUsingAPrivateNameRemovesTheControl() {
        val root = record("line", "[00:00:01] 对方 1：看风筝。")
        val choices = mapOf(root.id to mapOf(0 to line(root.id, 0)))
        val original = ConversationTranscript(root, root)
        fun eligible(source: ConversationTranscript = original, detail: TranscriptDetail = TranscriptDetail(root.body)): Boolean {
            val paragraph = readableConversation(listOf(source), mapOf(root.id to detail)).single()
            return paragraph.backupLines(choices, mapOf(root.id to source)).isNotEmpty()
        }
        assertTrue(eligible())
        assertFalse(eligible(original.copy(revision = root.copy(id = "corrected"))))
        assertFalse(eligible(original.copy(revision = root.copy(sensitivity = "private"))))
        assertFalse(eligible(original.copy(aliases = mapOf("1" to ParticipantAlias("1", "来宾", "version", true)))))
        assertFalse(eligible(detail = TranscriptDetail(root.body, relisten = mapOf(0 to "不同的文字。"))))
        assertFalse(eligible(detail = TranscriptDetail("对方 1：不同的文字。")))
    }

    @Test fun withdrawingBackupStopsBothLateAndAlreadyPlayingRemoteRequestsWithoutStoppingLocalAudio() {
        val player = SamplePlayback()
        val item = line("first", 0)
        val owner = Any()
        val pending = player.toggle(item.key, owner, item.audio)!!
        player.stopBackupLine()
        var closed = 0
        player.play(pending, { fail("Started late") }, { closed++ })
        val playing = player.toggle(item.key, owner, item.audio)!!
        player.play(playing, {}, { closed++ })
        player.stopBackupLine()
        assertEquals(2, closed)
        assertNull(player.speaker.value)
        val local = player.toggle(item.audio.key, owner, item.audio)!!
        player.stopBackupLine()
        assertTrue(player.isActive(local))
        player.stopOwned(owner)
        assertNull(player.speaker.value)
    }

    @Test fun errorsForAParticularLineDistinguishOfflinePermissionLossAndInvalidBackups() {
        assertEquals(R.string.backup_line_offline, CloudIssue.OFFLINE.lineProblem())
        assertEquals(R.string.backup_line_access, CloudIssue.ACCESS.lineProblem())
        assertEquals(R.string.backup_line_invalid, CloudIssue.INVALID.lineProblem())
        assertEquals(R.string.backup_line_changed, CloudIssue.CHANGED.lineProblem())
        assertEquals(R.string.backup_line_missing, CloudIssue.MISSING.lineProblem())
    }

    @Test fun stoppingTheArchiveCancelsOnlyItsOwnClipEvenWhenTheSameSentenceExistsLocallyAndInBothBackups() {
        val player = SamplePlayback()
        val direct = line("shared", 0)
        val archive = direct.copy(fromArchive = true)
        val owner = Any()
        val pending = player.toggle(archive.key, owner, archive.audio)!!
        player.stopBackupLine()
        assertTrue(player.isActive(pending))
        player.stopArchiveLine()
        var closed = 0
        player.play(pending, { fail("Archive was disabled") }, { closed++ })
        val active = player.toggle(archive.key, owner, archive.audio)!!
        player.play(active, {}, { closed++ })
        player.stopArchiveLine()
        assertNull(player.speaker.value)
        assertEquals(2, closed)
        for (key in listOf(direct.key, archive.audio.key)) {
            val other = player.toggle(key, owner, direct.audio)!!
            player.stopArchiveLine()
            assertTrue(player.isActive(other))
            player.stopOwned(owner)
        }
    }
}
