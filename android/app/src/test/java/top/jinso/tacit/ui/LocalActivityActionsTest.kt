package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.DeletionImpact
import top.jinso.tacit.data.LocalActivityDescription
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import java.time.Instant
import java.time.LocalDate

class LocalActivityActionsTest {
    @Test fun supportsBothLocalDraftsAndSummariesAndRejectsSharedOrMixedRows() {
        val draft = row("draft", "paper")
        val formal = row("formal", "ink")
        val mixed = row("embedded", "pen")
        val roots = setOf("paper", "ink", "pen")
        val day = LocalTimelineDay(null, listOf(
            segment("shared", setOf("computer")),
            segment("mixed", setOf("computer", "pen")),
            segment("pure-local-copy", setOf("ink")),
        ))
        val all = phoneTimelineEntries(listOf(draft, formal, mixed), day, roots)
        val restricted = mixedActivityRoots(listOf(day), roots)
        assertEquals(setOf("paper", "ink"), all.mapNotNull { it.editableActivity(roots, restricted) }
            .flatMap { it.roots }.toSet())
        assertEquals(setOf("shared", "mixed"), all.filterIsInstance<PhoneTimelineEntry.Shared>()
            .map { it.segment.item.id }.toSet())
        assertNull(PhoneTimelineEntry.Local(mixed).editableActivity(roots, restricted))
        assertNull(PhoneTimelineEntry.Local(row("partial", "pen", "computer")).editableActivity(roots, emptySet()))
    }

    @Test fun theDescriptionFollowsTheSameMembersAcrossSummariesAndAUniqueGrowth() {
        val draft = row("draft", "paper", "ink")
        val edit = LocalActivityDescription(setOf("paper", "ink"), "Make a paper kite.")
        val formal = row("formal", "paper", "ink", "string")
        val first = summary("Prepare white paper.")
        val rewritten = first.copy(summary = "Prepare blue paper.")
        assertNull(draft.phoneSummary(emptyMap(), emptySet()))
        assertEquals(first, formal.phoneSummary(listOf(first).indexByConversationRoot(), emptySet()))
        assertEquals(rewritten, formal.phoneSummary(listOf(rewritten).indexByConversationRoot(), emptySet()))
        assertEquals(mapOf("draft" to edit.text), localActivityDescriptions(listOf(draft), listOf(edit)))
        assertEquals(mapOf("formal" to edit.text), localActivityDescriptions(listOf(formal), listOf(edit)))
        assertTrue(localActivityDescriptions(listOf(row("a", "paper"), row("b", "ink")), listOf(edit)).isEmpty())
        assertTrue(localActivityDescriptions(listOf(row("a", "paper")), listOf(edit)).isEmpty())
    }

    @Test fun changingMembersOrAudioCountRequiresAnotherConfirmation() {
        val original = row("one-activity", "paper", "ink")
        val preview = LocalActivityDeletePreview(original.activityTarget(), "White paper", 0, 2, unknownRange = false,
            impact = DeletionImpact(emptySet(), null))
        val changed = row("one-activity", "paper", "ink", "string")
        val sibling = row("other-activity", "scissors")
        val latest = requireNotNull(currentLocalActivity(preview.target, listOf(changed, sibling),
            setOf("paper", "ink", "string", "scissors"), emptySet()))
        val refreshed = preview.copy(target = latest.activityTarget(), retainedAudio = 3)
        assertEquals(setOf("paper", "ink", "string"), refreshed.target.roots)
        assertFalse(preview.matches(refreshed))
        assertTrue(refreshed.matches(refreshed.copy(description = "A new summary of the same activity")))
        assertFalse(refreshed.matches(refreshed.copy(retainedAudio = 2)))
        assertFalse(refreshed.matches(refreshed.copy(unknownRange = true)))
        val paired = refreshed.copy(impact = DeletionImpact(setOf("edit"), SyncDestination("desk", "phone")))
        assertFalse(refreshed.matches(paired))
        assertFalse(paired.matches(paired.copy(impact = paired.impact.copy(corrections = setOf("new-edit")))))
        assertFalse(paired.matches(paired.copy(impact = paired.impact.copy(computer = null))))
        assertNull(currentLocalActivity(preview.target, listOf(changed, sibling),
            setOf("paper", "ink", "string", "scissors"), setOf("string")))
        assertNull(currentLocalActivity(preview.target, listOf(row("left", "paper"), row("right", "ink")),
            setOf("paper", "ink"), emptySet()))
    }

    @Test fun deletingAudioDistinguishesLocalCopiesCorrectionsAndComputerRequestsInBothLanguages() {
        val local = DeletionImpact(emptySet(), null)
        val synced = DeletionImpact(setOf("ink", "paper"), SyncDestination("desk", "phone"))
        for (lang in listOf(AppLang.ZH, AppLang.EN)) {
            val strings = TestStrings(lang)
            val zh = lang == AppLang.ZH
            val audio = recordDeletionMessage(Sources.AUDIO, local, strings)
            assertTrue(audio.contains(if (zh) "原声" else "original audio"))
            assertTrue(audio.contains(if (zh) "转写文字" else "transcript"))
            assertTrue(audio.contains(if (zh) "无法确定范围的录音会保留" else "that audio stays on the phone"))
            val computer = if (zh) "请求当前电脑删除对应文字" else "ask the connected computer to delete matching text"
            assertFalse(audio.contains(computer))
            val warning = recordDeletionMessage(Sources.AUDIO, synced, strings)
            assertTrue(warning.contains(computer))
            assertTrue(warning.contains(if (zh) "2 条关联修正" else "2 related corrections"))
            assertTrue(synced.details(strings).all { it in warning })
            assertTrue(local.details(strings).isEmpty())
            val correction = recordDeletionMessage(Sources.CORRECTION, synced.copy(corrections = setOf("ink")), strings)
            assertTrue(correction.contains(if (zh) "保留原始记录和原声" else "original record and audio will stay"))
            assertTrue(correction.contains(if (zh) "1 条关联修正" else "1 related correction."))
        }
    }

    private fun row(key: String, vararg roots: String) = AudioConversationRow(key, 0,
        roots.map { HistoryRecord(it, "android.audio", "Conversation", "Testing a paper kite.", 0, 1000, null, "normal", null, 0) },
        private = false, conversationId = "same-recording")

    private fun segment(id: String, roots: Set<String>) = LocalTimelineItem(LocalDate.of(2030, 5, 1),
        TimelineItem(id, Instant.EPOCH, "Paper kite", "", emptyList(), emptySet(), roots))

    private fun summary(text: String) =
        ConversationSummary("summary", listOf("paper", "ink", "string"), 0, 1000, "Paper kites", text, emptyList())
}
