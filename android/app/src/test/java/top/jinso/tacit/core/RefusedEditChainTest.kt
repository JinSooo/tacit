package top.jinso.tacit.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Review 2026-12-12: a speaker change refused with 409 in one upload batch left the sentence edit built on it, saved
 * before that receipt arrived, in place on the phone and stuck in its queue. Every version built on a refused one goes.
 */
class RefusedEditChainTest {
    // root <- speaker change A <- text edit B; the computer's own edit C is built on root.
    private val bases = mapOf("A" to "root", "B" to "A", "C" to "root", "D" to "C")

    @Test fun aVersionBuiltOnARefusedOneIsRefusedWithIt() {
        val refused = setOf("A")
        fun base(id: String) = rejectedEditBase(id, bases::get, refused::contains)
        assertEquals("A", base("A"))
        assertEquals("A", base("B"))
        assertNull(base("C"))
        assertNull(base("D"))
        assertNull(base("root"))
    }

    @Test fun aCycleInStoredBasesEnds() {
        assertNull(rejectedEditBase("x", mapOf("x" to "y", "y" to "x")::get) { false })
    }
}
