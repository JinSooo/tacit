package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.sync.TimelineOriginal
import java.time.Instant

class TimelineDetailsTest {
    @Test fun showsTheEllipsisOnlyWhileTheOriginalIsTruncated() {
        val preview = TimelineOriginal("fixture", "mac.audio", "Fixture", "Check the blue", Instant.EPOCH, bodyTruncated = true)
        val complete = preview.copy(body = "Check the blue label.", bodyTruncated = false)
        assertEquals("Check the blue…", preview.withBodyEllipsis(preview.body))
        assertEquals("Check the blue…", preview.withBodyEllipsis("Check the blue…"))
        assertEquals("Check the blue label.", complete.withBodyEllipsis(complete.body))
    }
}
