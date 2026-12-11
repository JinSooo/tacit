package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class ExpiredScreenTextTest {
    @Test fun expiredScreenOriginalKeepsItsFlagAfterConflictRetry() = runBlocking {
        var calls = 0
        val originals = readTimelineOriginals(setOf("synthetic")) { _, request ->
            calls++
            when (calls) {
                1 -> JSONObject("""{"records":[{"id":"synthetic","source":"mac.screen","title":"Synthetic","t_start":"2020-01-01T00:00:00Z","body":"old text"}],"next_cursor":"old"}""")
                2 -> {
                    assertEquals("old", request.getString("cursor"))
                    throw DeviceStatus(409, "record changed")
                }
                else -> JSONObject("""{"records":[{"id":"synthetic","source":"mac.screen","title":"Synthetic","t_start":"2020-01-01T00:00:00Z","body":"","body_expired":true}]}""")
            }
        }
        val record = originals.single()
        assertEquals("", record.body)
        assertEquals(true, record.bodyExpired)
    }
}
