package top.jinso.tacit.sync

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.File
import java.time.Instant

class RelayRateLimitTest {
    private var elapsed = 0L
    private val wallTime = Instant.parse("2026-11-24T00:00:00Z").toEpochMilli()
    private val rateLimit = RelayRateLimit({ elapsed }, { wallTime })
    private var calls = 0
    private var status = 200
    private var retryAfter: String? = null
    private val first = RelayConfig("https://relay.example", "space-1", "up", "down", "token")
    private fun mailbox(config: RelayConfig = first, limit: RelayRateLimit = rateLimit) = RelayMailbox(config, rateLimit = limit) { _, _, _, _, _, _ ->
        calls++
        DeviceHttpReply(status, """{"messages":[]}""".toByteArray(), retryAfter)
    }

    @Test fun inFlight429StillPausesAfterSuccessResetsTheExpiredCooldown() {
        val space = first.space
        rateLimit.afterResponse(space, null, 429, null)
        elapsed += 60_000

        val firstRequest = checkNotNull(rateLimit.beforeRequest(space))
        val secondRequest = checkNotNull(rateLimit.beforeRequest(space))
        val thirdRequest = checkNotNull(rateLimit.beforeRequest(space))
        val fourthRequest = checkNotNull(rateLimit.beforeRequest(space))
        rateLimit.afterResponse(space, firstRequest, 200, null)
        rateLimit.afterResponse(space, secondRequest, 429, null)

        elapsed += 30_000
        rateLimit.afterResponse(space, thirdRequest, 200, null)
        rateLimit.afterResponse(space, fourthRequest, 429, "7200")
        assertStatus(429) { rateLimit.beforeRequest(space) }
        elapsed += 30_000
        assertEquals(60_000L, checkNotNull(rateLimit.beforeRequest(space)).delay)
    }

    @Test fun rateLimitMatchesSharedFixtures() {
        val fixtures = JSONArray(File("../../schema/fixtures/relay-backoff.json").readText())
        for (caseIndex in 0 until fixtures.length()) {
            val sample = fixtures.getJSONObject(caseIndex)
            val name = sample.getString("name")
            val now = Instant.parse(sample.getString("now")).toEpochMilli()
            elapsed = 0
            calls = 0
            val limit = RelayRateLimit({ elapsed }, { now + elapsed })
            val responses = sample.getJSONArray("responses")
            val client = mailbox(limit = limit)

            for (index in 0 until responses.length()) {
                val response = responses.getJSONObject(index)
                val pauseMillis = response.getLong("pauseSeconds") * 1_000
                status = response.getInt("status")
                retryAfter = if (response.isNull("retryAfter")) null else response.getString("retryAfter")
                if (status == 200) client.scan {}
                else assertStatus(status) { client.scan {} }
                assertEquals("$name response $index", index + 1, calls)

                if (pauseMillis > 0) {
                    elapsed += pauseMillis - 1
                    assertStatus(429) { client.scan {} }
                    assertEquals("$name cooldown $index", index + 1, calls)
                    elapsed++
                }
            }
            status = 200
            client.scan {}
            assertEquals("$name final response", responses.length() + 1, calls)
        }
    }

    @Test fun cooldownStopsForegroundPollsAndOtherClientsInTheSameSpace() {
        status = 429
        assertStatus(429) { mailbox().scan {} }
        for (seconds in listOf(0L, 30L, 59L)) {
            elapsed = seconds * 1_000
            assertStatus(429) { mailbox(first.copy(down = "older")).get("original") }
            assertStatus(429) { mailbox().scan {} }
        }
        assertEquals(1, calls)
        status = 200
        mailbox(first.copy(space = "space-2")).scan {}
        assertEquals(2, calls)

        elapsed = 60_000
        status = 429
        assertStatus(429) { mailbox().scan {} }
        elapsed += 119_999
        assertStatus(429) { mailbox().scan {} }
        assertEquals(3, calls)

        elapsed++
        status = 200
        mailbox().scan {}
        status = 429
        assertStatus(429) { mailbox().scan {} }
        elapsed += 60_000
        status = 200
        mailbox().scan {}
        assertEquals(6, calls)
    }

    @Test fun retryAfterIsCappedAndFullMailboxCanStillBeDrained() {
        retryAfter = "86400"
        status = 429
        assertStatus(429) { mailbox().scan {} }
        elapsed = 6 * 3_600_000L - 1
        assertStatus(429) { mailbox().scan {} }
        assertEquals(1, calls)

        elapsed++
        status = 507
        assertStatus(507) { mailbox().scan {} }
        status = 200
        mailbox().delete("read-message")
        assertEquals(3, calls)
    }

    @Test fun exponentialDelayCapsAtOneHourAndUnderstandsHttpDate() {
        status = 429
        for (seconds in listOf(60L, 120L, 240L, 480L, 960L, 1920L, 3600L, 3600L)) {
            assertStatus(429) { mailbox().scan {} }
            elapsed += seconds * 1_000 - 1
            assertStatus(429) { mailbox().scan {} }
            elapsed++
        }
        assertEquals(8, calls)

        retryAfter = "Tue, 24 Nov 2026 02:00:00 GMT"
        assertStatus(429) { mailbox().scan {} }
        elapsed += 7_199_999
        assertStatus(429) { mailbox().scan {} }
        assertEquals(9, calls)
        elapsed++
        status = 200
        mailbox().scan {}
        assertEquals(10, calls)
    }

    @Test fun publicHelloCannotResetTheSpaceBackoffBeforeAnotherRejectedWrite() {
        var writes = 0
        fun writer() = RelayMailbox(first, rateLimit = rateLimit) { method, _, _, _, _, _ ->
            if (method == "PUT") {
                writes++
                DeviceHttpReply(429)
            } else DeviceHttpReply(200, """{"tacit_relay":1,"limits":{"message_bytes":1024}}""".toByteArray())
        }
        val mail = DeviceEnvelope.Request(byteArrayOf(1), "pending")
        assertStatus(429) { writer().put(mail) }

        elapsed = 60_000
        assertStatus(429) { writer().put(mail) }
        elapsed = 179_999
        assertStatus(429) { writer().put(mail) }
        assertEquals(2, writes)

        elapsed++
        assertStatus(429) { writer().put(mail) }
        assertEquals(3, writes)
    }

    private fun assertStatus(expected: Int, request: () -> Unit) {
        assertEquals(expected, assertThrows(RelayStatus::class.java, request).status)
    }
}
