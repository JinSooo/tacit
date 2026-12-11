package top.jinso.tacit.data

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EditHintsTest {
    private val values = mutableMapOf<String, Int>()
    private fun run() = EditHints({ values[it] ?: 0 }, { key, value -> values[key] = value })

    @Test fun countsOnlyVisibleRunsAndStopsAfterThree() {
        val hint = EditHints.Kind.TIMELINE
        run().recordAppearance(hint, visible = false)
        val first = run()
        assertTrue(first.shouldShow(hint, hasContent = true))
        repeat(3) { first.recordAppearance(hint, visible = true) }
        val second = run()
        assertTrue(second.shouldShow(hint, hasContent = true))
        second.recordAppearance(hint, visible = true)
        val third = run()
        assertTrue(third.shouldShow(hint, hasContent = true))
        third.recordAppearance(hint, visible = true)
        assertTrue(third.shouldShow(hint, hasContent = true))
        val fourth = run()
        assertFalse(fourth.shouldShow(hint, hasContent = true))
        assertTrue(fourth.shouldShow(EditHints.Kind.CONVERSATION, hasContent = true))
    }

    @Test fun openingKeepsTheHintAndCompletionHidesItPermanently() {
        val hints = run()
        for (hint in EditHints.Kind.entries) {
            hints.recordAction(hint, completed = false)
            assertTrue(hints.shouldShow(hint, hasContent = true))
            hints.recordAction(hint, completed = true)
            assertFalse(hints.shouldShow(hint, hasContent = true))
            assertFalse(run().shouldShow(hint, hasContent = true))
        }
    }

    @Test fun requiresAnActivityOrEditableLine() {
        val hints = run()
        for (hint in EditHints.Kind.entries) {
            assertFalse(hints.shouldShow(hint, hasContent = false))
            assertTrue(hints.shouldShow(hint, hasContent = true))
        }
    }
}
