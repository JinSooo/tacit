package top.jinso.tacit.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.bouncycastle.crypto.hpke.HPKE
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.sharedGrant
import top.jinso.tacit.data.CaptureState
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.OperationJournal
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.RecentOperation
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.learnSummaryPointLimit
import top.jinso.tacit.data.summaryUploadPointLimit
import java.io.IOException
import java.time.Instant
import java.time.LocalDate

class RelaySyncTest {
    private val hub = DeviceEnvelope.generate()
    private val phone = DeviceEnvelope.generate()
    private val hubKey = DeviceEnvelope.public(hub).base64url()
    private val protocol = DeviceMessages(hubKey, phone, "android-aebagbaf")
    private val config = RelayConfig("https://relay.example.test", id(1), id(2), id(3), "fixture_token_0123456789")
    private val fake = FakeMailbox()
    private val state = JSONObject().put("relay", config.json())
    private var now = 1_000_000L
    private var saved = state.toString()
    private fun journal(data: JSONObject = JSONObject(saved)) = RelayJournal(data, { saved = data.toString() }, { now })

    private inner class OperationDisk {
        private var data: String? = null
        fun update(block: OperationJournal.() -> Unit): Boolean {
            val journal = OperationJournal(data?.let(::JSONObject), "test-pairing", now)
            journal.block()
            data = journal.snapshot().toString()
            return true
        }

        fun publisher() = OperationPublisher(::update) { now }
    }

    @Test fun directOperationPublishIsSealedAndRetriesTheSameEventsAfterLostReply() {
        val disk = OperationDisk()
        disk.update {
            uploadAttempts(listOf("fixture raw record id"))
            captureState(CaptureState.GRANTED, now)
        }
        val acceptedByHub = mutableListOf<String>()
        val client = DeviceClient(hubKey, phone, { wire ->
            val request = openRequest(wire)
            assertEquals(PUBLISH_OPERATIONS, request.getString("op").removePrefix("phone/1/"))
            val body = request.getJSONObject("body")
            assertEquals("capture.state", body.getJSONArray("events").getJSONObject(3).getString("operation"))
            assertFalse(body.toString().contains("fixture raw record id"))
            assertFalse(wire.toString(Charsets.UTF_8).contains("trace_key"))
            acceptedByHub += body.toString()
            if (acceptedByHub.size == 1) throw IOException("synthetic lost reply")
            DeviceHttpReply(200, seal(request.getString("nonce"), operationReply(body)))
        }, "android-aebagbaf")
        disk.publisher().direct(client::send)
        disk.publisher().direct(client::send)
        assertEquals(2, acceptedByHub.size)
        assertEquals(acceptedByHub.first(), acceptedByHub.last())
        disk.update { assertNull(batch()) }
    }

    @Test fun publishingOnAnOldHubKeepsEvidenceAndDoesNotDisableThePairedClient() {
        val disk = OperationDisk()
        disk.update { uploadAttempts(listOf("fixture")) }
        val ops = mutableListOf<String>()
        val client = DeviceClient(hubKey, phone, { wire ->
            val request = openRequest(wire)
            val op = request.getString("op").removePrefix("phone/1/").also(ops::add)
            val reply = if (op == PUBLISH_OPERATIONS) JSONObject().put("status", 400) else receipt()
            DeviceHttpReply(200, seal(request.getString("nonce"), reply))
        }, "android-aebagbaf")
        disk.publisher().direct(client::send)
        disk.publisher().direct(client::send)
        assertEquals(1, client.send("ingest").getInt("accepted"))
        assertEquals(listOf(PUBLISH_OPERATIONS, "ingest"), ops)
        now += 6 * 3_600_000L
        disk.update { assertEquals(3, batch()!!.events.size) }
    }

    @Test fun relayDepositAndRestartWaitForAnAuthenticatedOperationReceipt() {
        val disk = OperationDisk()
        disk.update {
            uploadAttempts(listOf("fixture raw record id"))
            captureState(CaptureState.DISABLED, now)
        }
        lateinit var body: JSONObject
        fake.onPut = { _, wire ->
            val request = openRequest(wire)
            assertEquals(PUBLISH_OPERATIONS, request.getString("op").removePrefix("phone/1/"))
            body = request.getJSONObject("body")
            assertEquals("capture.state", body.getJSONArray("events").getJSONObject(3).getString("operation"))
            assertFalse(body.toString().contains("fixture raw record id"))
            assertFalse(wire.toString(Charsets.UTF_8).contains("trace_key"))
        }
        disk.publisher().relay(protocol, fake.client())
        val nonce = fake.puts.single()
        disk.update { assertEquals(4, batch()!!.events.size) }
        disk.publisher().relay(protocol, fake.client())
        assertEquals(listOf(nonce), fake.puts)
        fake.down[nonce] = "{}".toByteArray()
        disk.publisher().relay(protocol, fake.client())
        disk.update { assertEquals(4, batch()!!.events.size) }
        assertTrue(fake.deleted.isEmpty())

        fake.down[nonce] = seal(nonce, operationReply(body))
        val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail("Diagnostic reply is not an ingest receipt") })
        exchange.drain(operationReplyIds = setOf(nonce))
        assertTrue(fake.deleted.isEmpty())
        disk.publisher().relay(protocol, fake.client())
        disk.update { assertNull(batch()); assertNull(mail) }
        assertEquals(listOf(nonce), fake.deleted)
    }

    @Test fun recentRelayProbePersistsAcrossRestartAndOnlyAcknowledgesItsAuthenticatedBatch() {
        val phone = SyncDestination("fictional-hub", "fictional-pair")
        val event = RecentOperation(now, DiagnosticButton.DEVICE_DISCONNECT)
        val disk = RecentTestOutbox(event)
        val operations = mutableListOf<String>()
        lateinit var published: JSONObject
        fake.onPut = { nonce, wire ->
            val request = openRequest(wire)
            val op = request.getString("op").removePrefix("phone/1/").also(operations::add)
            if (op == OPERATION_CAPABILITIES) {
                fake.down[nonce] = seal(nonce, JSONObject().put("status", 200)
                    .put("body", JSONObject().put("recent_events", 1)))
            } else {
                assertEquals(PUBLISH_OPERATIONS, op)
                published = request.getJSONObject("body")
                val observation = published.getJSONArray("events").getJSONObject(0)
                assertEquals(event.id, observation.getString("trace_key"))
                assertEquals(event.at, observation.getLong("at_ms"))
                assertEquals("device.disconnect", observation.getJSONObject("attrs").getString("button_id"))
            }
        }
        RecentOperationPublisher { now }.relay(phone, disk, protocol, fake.client())
        assertEquals(listOf(OPERATION_CAPABILITIES), operations)
        val restarted = RecentOperationPublisher { now }
        restarted.relay(phone, disk, protocol, fake.client())
        assertEquals(listOf(OPERATION_CAPABILITIES, PUBLISH_OPERATIONS), operations)
        val nonce = fake.puts.last()
        restarted.relay(phone, disk, protocol, fake.client())
        assertNotNull(disk.batch(64))
        fake.down[nonce] = seal(nonce, operationReply(published))
        restarted.relay(phone, disk, protocol, fake.client())
        assertNull(disk.batch(64))
        assertNull(disk.mail())
        assertEquals(fake.puts, fake.deleted)
    }

    private fun openRequest(wire: ByteArray) = JSONObject(DeviceEnvelope.open(JSONObject(wire.toString(Charsets.UTF_8)),
        DeviceEnvelope.REQUEST_INFO, "android-aebagbaf", hub, DeviceEnvelope.public(phone).base64url()))

    private fun operationReply(body: JSONObject) = JSONObject().put("status", 200).put("body",
        JSONObject().put("accepted", body.getJSONArray("events").length()).put("gaps", body.optJSONArray("gaps")?.length() ?: 0))

    @Test fun depositsReadsAndDeletesAuthenticatedReply() = runBlocking {
        val journal = journal()
        val request = protocol.request("ingest", JSONObject())
        val applied = mutableListOf<String>()
        fake.onPut = { nonce, wire ->
            val plaintext = DeviceEnvelope.open(JSONObject(wire.toString(Charsets.UTF_8)),
                DeviceEnvelope.REQUEST_INFO, "android-aebagbaf", hub, DeviceEnvelope.public(phone).base64url())
            assertEquals(nonce, JSONObject(plaintext).getString("nonce"))
            fake.down[nonce] = seal(nonce, receipt())
        }
        val exchange = RelayExchange(protocol, journal, fake.client(), { delivery, body ->
            assertTrue(uploadReceipt(body, delivery.ids.size).isEmpty())
            applied += delivery.ids
        })
        exchange.sendWrite("ingest", request, listOf("record-1"))
        assertEquals(listOf("record-1"), applied)
        assertEquals(listOf(request.nonce), fake.deleted)
        assertTrue(journal.deliveries().isEmpty())
    }

    @Test fun originalPagesStayOutOfPersistentJournalEvenIfTheNextPageIsOffline() = runBlocking {
        val journal = journal()
        val exchange = RelayExchange(protocol, journal, fake.client(), { _, _ -> fail() })
        val before = saved
        var pages = 0
        fake.onPut = { nonce, wire ->
            val request = JSONObject(DeviceEnvelope.open(JSONObject(wire.toString(Charsets.UTF_8)),
                DeviceEnvelope.REQUEST_INFO, "android-aebagbaf", hub, DeviceEnvelope.public(phone).base64url()))
            assertEquals("records.get", request.getString("op").removePrefix("phone/1/"))
            assertFalse(request.getJSONObject("body").has("include_private"))
            if (++pages == 2) throw IOException("合成离线")
            val record = JSONObject().put("id", "raw").put("source", "mac.wechat")
                .put("t_start", "2026-11-24T10:00:00Z").put("body", "仅限内存的合成原文")
            val body = JSONObject().put("records", JSONArray(listOf(record))).put("next_cursor", "page-two")
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", body))
        }
        try {
            val active = mutableSetOf<String>()
            readTimelineOriginals(setOf("raw")) { op, body -> exchange.sendTransient(op, body, active) }
            fail("Expected offline read to fail")
        } catch (_: IOException) { }
        assertEquals(2, pages)
        assertEquals(before, saved)
        assertTrue(journal.deliveries().isEmpty())
        assertTrue(fake.down.isEmpty())
    }

    @Test fun anOldOutstandingMailboxReadCannotCountAsANewCleanupPoll() = runBlocking {
        val request = protocol.request("audio.sync", ExplicitCleanup.request())
        // A 0.32 request is still in flight at upgrade. It has no receipt-pinning marker.
        val entry = JSONObject().put("box", config.down).put("op", "audio.sync")
            .put("ids", JSONArray()).put("at", now)
        val old = journal(JSONObject(saved).put("relayJournal", JSONObject().put(request.nonce, entry)))
        val response = JSONObject().put("purge_before", Instant.ofEpochMilli(now).toString())
            .put("delete_conversations", JSONArray())
        fake.down[request.nonce] = seal(request.nonce, JSONObject().put("status", 200).put("body", response))
        val seen = mutableListOf<Boolean>()
        val exchange = RelayExchange(protocol, old, fake.client(), { delivery, _ ->
            seen.add(delivery.legacyAudioPoll)
        })
        exchange.drain()
        assertEquals(listOf(true), seen)
        assertEquals(response.getString("purge_before"), journal().reply(request.nonce)!!
            .getJSONObject("body").getString("purge_before"))
    }

    @Test fun theFirstAuthenticatedPurgeIsPinnedBeforeSavingItsReplyOrDeletingMail() = runBlocking {
        val first = now
        val requested = java.time.Instant.ofEpochMilli(first + 30_000).toString()
        val response = JSONObject().put("purge_before", requested).put("delete_conversations", JSONArray())
        fake.onPut = { nonce, _ ->
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", response))
        }
        val pins = mutableMapOf<String, Long>()
        val failing = RelayMailbox(config, http = { method, url, token, body, budget, wait ->
            if (method == "DELETE") throw java.io.IOException("lost mailbox delete")
            fake.http(method, url, token, body, budget, wait)
        })
        fun receive(delivery: RelayJournal.Delivery, body: JSONObject) {
            assertEquals("audio.sync", delivery.op)
            assertFalse(delivery.legacyAudioPoll)
            val cutoff = checkNotNull(ExplicitCleanup.parse(body).purgeBefore)
            if (pins.isEmpty()) assertFalse(saved.contains("purge_before"))
            pins.putIfAbsent(cutoff, now)
        }
        val exchange = RelayExchange(protocol, journal(), failing, ::receive)
        assertTrue(runCatching { exchange.send("audio.sync", ExplicitCleanup.request()) }.isFailure)
        assertTrue(saved.contains("purge_before"))
        assertEquals(first, pins[requested])
        now += 20_000
        val recovered = RelayExchange(protocol, journal(), fake.client(), ::receive)
        recovered.drain()
        assertTrue(fake.down.isEmpty())
        assertEquals(requested, recovered.send("audio.sync", ExplicitCleanup.request()).getString("purge_before"))
        assertEquals(first, pins[requested])
    }

    @Test fun mailboxSummaryVocabularyGoesToTheCacheWithoutEnteringReplayStorage() = runBlocking {
        val journal = journal()
        var cached: JSONArray? = null
        val exchange = RelayExchange(protocol, journal, fake.client(), { delivery, body ->
            assertEquals("conversations", delivery.op)
            cached = body.getJSONArray("known_terms")
        })
        fake.onPut = { nonce, wire ->
            val request = openRequest(wire)
            assertEquals("", request.getJSONObject("body").getString("known_terms_hash"))
            val body = JSONObject().put("known_terms", JSONArray(listOf("Cobalt Shelf")))
                .put("conversations", JSONArray())
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", body))
        }
        val reply = exchange.send("conversations", JSONObject().put("known_terms_hash", ""))
        assertEquals("Cobalt Shelf", cached?.getString(0))
        assertEquals(0, reply.getJSONArray("conversations").length())
        assertFalse(reply.has("known_terms"))
        assertFalse(saved.contains("Cobalt Shelf"))
        assertFalse(saved.contains("known_terms"))
    }

    @Test fun ordinarySyncLeavesAuthenticatedProjectionPushForTimelinePoll() {
        val nonce = id(5)
        fake.down[nonce] = seal(nonce, JSONObject().put("kind", "projection.reset").put("epoch", 3))
        val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
        exchange.drain()
        assertTrue(fake.down.containsKey(nonce))
        exchange.drain { assertEquals(3, it.getInt("epoch")); true }
        assertEquals(listOf(nonce), fake.deleted)
    }

    // 回归（2026-11-24 审查第 3 条）
    @Test fun anOlderMailboxReplyCannotRegrantAccessOrDiscardAnEditAfterADirectRoleCheck() {
        for (operation in listOf("relay", "projection.pull", "projection.ack")) {
            val nonce = id(25)
            val pending = JSONObject().put(operation, JSONObject().put("nonce", nonce).put("epoch", 0)
                .put("cursor", 0).put("at", now))
            val data = JSONObject(saved).put("hub", "test-hub").put("device", "test-phone")
                .put("relayTimeline", JSONObject().put("box", config.down).put("role", "view")
                    .put("roleAt", now).put("pending", pending))
            val cache = testCache()
            val timeline = TimelineSync(cache)
            val relay = RelayTimeline(data, config.down, cache, timeline, { saved = data.toString() }, { now })
            assertTrue(RelayTimeline.directRole(data, JSONObject().put("role", "view").put("shared_revision", 8)))
            saved = data.toString()
            relay.role("view")
            val body = JSONObject("""{"role":"view","shared_revision":3,"epoch":1,"cursor":0,"more":false,"reset":false,"changes":[]}""")
            val response = JSONObject().put("status", if (operation.endsWith("ack")) 403 else 200).put("body", body)
            relay.reply(nonce, response, protocol)
            assertEquals(operation, 8L, data.sharedGrant()?.revision)
            assertEquals(operation, 8L, JSONObject(saved).sharedGrant()?.revision)
            assertFalse(nonce in relay.replyIds)
        }
    }

    private inner class TimelinePoll {
        private val cache = testCache()
        private val timeline = TimelineSync(cache)
        val sent = mutableListOf<String>()

        init {
            fake.onPut = { _, wire -> sent += openRequest(wire).getString("op").removePrefix("phone/1/") }
        }

        fun round() {
            val data = JSONObject(saved)
            val journal = journal(data)
            val state = RelayTimeline(data, config.down, cache, timeline, { saved = data.toString() }, { now })
            val mailbox = fake.client()
            val exchange = RelayExchange(protocol, journal, mailbox, { _, _ -> fail() })
            exchange.drain(timelineRequestIds = state.replyIds,
                onTimelineReply = { nonce, message -> state.reply(nonce, message, protocol) }, projection = state::push)
            state.postDue(protocol, mailbox::put)
        }

        fun reply(status: Int, body: JSONObject) {
            val nonce = fake.puts.last()
            fake.down[nonce] = seal(nonce, JSONObject().put("status", status).put("body", body))
        }
    }

    @Test fun emptyPollDoesNotWaitOrSendAgainAndPullsOnlyWhenDueForView() = with(TimelinePoll()) {
        round()
        now += 30_000
        val before = fake.calls.size
        round()
        assertEquals(listOf("list"), fake.calls.drop(before))
        assertEquals(listOf("relay"), sent)
        reply(200, JSONObject().put("role", "collect"))
        round()
        now += TIMELINE_RECHECK - 1
        round()
        assertEquals(listOf("relay"), sent)
        now++
        round()
        reply(200, JSONObject().put("role", "view"))
        round()
        repeat(3) { now += 30_000; round() }
        assertEquals(listOf("relay", "relay", "projection.pull"), sent)
        reply(200, JSONObject("""{"epoch":1,"cursor":0,"more":false,"reset":false,"changes":[]}"""))
        round()
        val idle = fake.calls.size
        now += TIMELINE_RECHECK - 1
        round()
        assertEquals(listOf("list"), fake.calls.drop(idle))
        val hint = id(5)
        fake.down[hint] = seal(hint, JSONObject().put("kind", "projection.hint").put("epoch", 1))
        round()
        assertEquals(listOf("relay", "relay", "projection.pull", "projection.pull"), sent)
    }

    // 回归（2026-11-24 第 2 轮审查第 1、3 条）：撤回后作废的拉取立即重发；中枢 503 不中断整轮。
    @Test fun staleOrFailedPullIsReplacedWithoutWaitingForTheDeliveryWindow() = with(TimelinePoll()) {
        round()
        reply(200, JSONObject().put("role", "view"))
        round()
        assertEquals(listOf("relay", "projection.pull"), sent)
        // The hub deletes the old pull reply and sends an invalidation instead; the next round pulls again.
        val notice = id(7)
        fake.down[notice] = seal(notice, JSONObject().put("kind", "projection.invalidate").put("epoch", 1)
            .put("to_seq", 3).put("items", org.json.JSONArray()))
        round()
        assertEquals(listOf("relay", "projection.pull", "projection.pull"), sent)
        // A busy hub answers 503: the round finishes and the pull is retried later, not after 24 hours.
        reply(503, JSONObject().put("error", "busy"))
        round()
        now += 30_000
        round()
        assertEquals(listOf("relay", "projection.pull", "projection.pull", "projection.pull"), sent)
    }

    // 回归（2026-11-24 第 3 轮审查第 1–3 条）：已知地址同时探测，几个连不上的地址不再把时间叠加耗尽；按优先顺序取。
    @Test fun knownAddressesAreProbedAtOnceAndChosenInOrder() = runBlocking {
        val started = System.nanoTime()
        val found = firstReachable(listOf("http://dead-1", "http://dead-2", "http://dead-3", "http://mac", "http://manual"), 300) { origin, timeout ->
            if (origin.contains("dead")) { Thread.sleep(timeout.toLong()); false } else true
        }
        val elapsed = (System.nanoTime() - started) / 1_000_000
        assertEquals("http://mac", found)
        assertTrue("probes ran one after another: ${elapsed}ms", elapsed < 800)
    }

    // 回归（2026-12-14 性能排查）：首选地址已经连上时，不再等其他不通地址超时，在家每次同步少等约 2 秒。
    @Test fun preferredAddressDoesNotWaitForUnreachableFallbacks() = runBlocking {
        val started = System.nanoTime()
        val found = firstReachable(listOf("http://mac", "http://dead-1", "http://dead-2"), 2_000) { origin, timeout ->
            if (origin.contains("dead")) { Thread.sleep(timeout.toLong()); false } else true
        }
        val elapsed = (System.nanoTime() - started) / 1_000_000
        assertEquals("http://mac", found)
        assertTrue("waited for unreachable fallbacks: ${elapsed}ms", elapsed < 1_000)
    }

    // 回归（2026-12-14 性能排查）：只有移动数据时，家里局域网地址和 .local 名字连不上，直接跳过；跨网可达的地址保留。
    @Test fun mobileDataSkipsHomeNetworkAddresses() {
        val known = listOf("http://192.168.1.20:47824", "http://10.0.0.5:47824", "http://169.254.3.4:47824",
            "http://studio.local:47824", "http://[fe80::1]:47824", "http://100.101.102.103:47824",
            "http://mac.example.ts.net:47824", "http://[fd7a:115c:a1e0::1]:47824")
        assertEquals(known, directCandidates(known, cellularOnly = false))
        assertEquals(listOf("http://100.101.102.103:47824", "http://mac.example.ts.net:47824", "http://[fd7a:115c:a1e0::1]:47824"),
            directCandidates(known, cellularOnly = true))
    }

    // 回归（2026-11-24 第 3 轮审查第 4 条）：确认回执一直失败时进入冷却，不再被拉取成功清零后和拉取来回交替。
    @Test fun persistentAckFailureCoolsDown() = with(TimelinePoll()) {
        round()
        reply(200, JSONObject().put("role", "view"))
        round()
        reply(200, JSONObject("""{"epoch":1,"cursor":5,"more":false,"reset":false,"changes":[]}"""))
        round()
        repeat(14) {
            when (sent.last()) {
                "projection.ack" -> reply(500, JSONObject().put("error", "failed"))
                "projection.pull" -> reply(200, JSONObject("""{"epoch":1,"cursor":5,"more":false,"reset":false,"changes":[]}"""))
            }
            now += 30_000
            round()
        }
        val acks = sent.count { it == "projection.ack" }
        assertTrue("ack retried without a cooldown: $sent", acks in 1..4)
        val before = sent.size
        repeat(3) { now += 30_000; round() }
        assertEquals("sent during the cooldown: ${sent.drop(before)}", before, sent.size)
    }

    // 回归（2026-11-24 第 2 轮审查第 2 条）：时间预算耗尽、没试完所有途径的发现不算失败，不进退避。
    @Test fun discoveryCutShortByTheBudgetDoesNotStartTheBackoff() = runBlocking {
        val backoff = DirectDiscoveryBackoff { now }
        var probes = 0
        repeat(2) {
            try {
                backoff.find("wifi-a", canRelay = true) { probes++; throw MacUnavailable(false, incomplete = true) }
                fail("Expected relay fallback")
            } catch (_: MacUnavailable) { }
        }
        assertEquals(2, probes)
    }

    // 回归（2026-11-24 审查第 3 条）
    @Test fun directDiscoveryFailureIsSharedUntilTheNetworkChangesOrBackoffExpires() = runBlocking {
        val backoff = DirectDiscoveryBackoff { now }
        var probes = 0
        suspend fun failed(route: String) {
            try {
                backoff.find(route, canRelay = true) { probes++; throw MacUnavailable(false) }
                fail("Expected relay fallback")
            } catch (_: MacUnavailable) { }
        }
        failed("wifi-a")
        failed("wifi-a")
        assertEquals(1, probes)
        failed("wifi-b")
        assertEquals(2, probes)
        now += TIMELINE_RECHECK
        failed("wifi-b")
        assertEquals(3, probes)
    }

    // 回归（2026-11-24 审查第 6 条）
    @Test fun retiredMailboxAppliesInvalidationAndResetBeforeDeletingEitherNotice() {
        val date = LocalDate.parse("2026-11-24")
        val cache = testCache(date)
        val timeline = TimelineSync(cache)
        val change = JSONObject().put("kind", "day").put("id", date.toString())
            .put("op", "upsert").put("data", JSONObject().put("brief", "虚构日程"))
        for ((kind, expected) in listOf("projection.invalidate" to ProjectionCursor(1, 1),
            "projection.reset" to ProjectionCursor(2, 0))) {
            val seq = expected.epoch
            cache.apply(1, seq, JSONArray(listOf(change.put("seq", seq))))
            assertTrue(date in cache.snapshots.value.days)
            val journal = journal(JSONObject().put("relay", config.json()))
            val write = protocol.request("delete", JSONObject())
            journal.track(config.down, write, "delete", listOf("fixture-record"), null)
            journal.config(null)
            fake.down[write.nonce] = seal(write.nonce, JSONObject().put("status", 200).put("body", JSONObject()))
            val nonce = id(expected.epoch.toInt() + 4)
            fake.down[nonce] = seal(nonce, JSONObject().put("kind", kind).put("epoch", expected.epoch)
                .put("to_seq", 2).put("items", JSONArray(listOf(JSONObject().put("kind", "day").put("id", date.toString())))))
            val exchange = RelayExchange(protocol, journal, fake.client(), { _, _ ->
                assertFalse(date in cache.snapshots.value.days)
            })
            exchange.drain(allowMove = false) {
                assertTrue(nonce in fake.down)
                assertEquals(listOf(config), journal.retired())
                timeline.push(it, view = false)
            }
            assertEquals(expected, cache.cursor)
            assertFalse(date in cache.snapshots.value.days)
            assertEquals(listOf(nonce, write.nonce), fake.deleted.takeLast(2))
            assertTrue(journal.retired().isEmpty())
        }
    }

    private fun testCache(today: LocalDate = LocalDate.parse("2026-11-24")) = TimelineCache(object : TimelineDisk {
        override fun read(owner: String): JSONObject? = null
        override fun write(owner: String, state: JSONObject) = Unit
        override fun clear() = Unit
        override fun storedBytes() = 0L
        override fun discard() = ReclaimedSpace(0)
    }) { today }.apply { bind("test-hub:test-phone") }

    @Test fun discardingCacheInvalidatesOldRepliesWithoutCancellingUploads() {
        val cache = testCache()
        val timeline = TimelineSync(cache)
        val data = JSONObject(saved)
        val uploadJournal = JSONObject().put("fixture", "pending upload")
        data.put("relayJournal", uploadJournal)
        fun pending(nonce: String) = JSONObject().put("nonce", nonce).put("epoch", 0).put("cursor", 0).put("at", now)
        val pullNonce = id(10)
        val ackNonce = id(11)
        val roleNonce = id(12)
        data.put("relayTimeline", JSONObject().put("box", config.down).put("role", "view")
            .put("lastPull", now).put("retryAt", now + TIMELINE_RECHECK)
            .put("pending", JSONObject().put("projection.pull", pending(pullNonce))
                .put("projection.ack", pending(ackNonce)).put("relay", pending(roleNonce))))
        assertTrue(RelayTimeline.invalidateAfterDiscard(data))
        timeline.discard()
        val relay = RelayTimeline(JSONObject(data.toString()), config.down, cache, timeline, {}, { now })
        val stalePage = JSONObject().put("status", 200).put("body", JSONObject().put("epoch", 1).put("cursor", 25)
            .put("more", false).put("reset", false).put("changes", JSONArray()))
        relay.reply(pullNonce, stalePage, protocol)
        relay.reply(ackNonce, JSONObject().put("status", 403), protocol)
        assertEquals(ProjectionCursor(), cache.cursor)
        assertEquals(setOf(roleNonce), relay.replyIds)
        assertEquals(uploadJournal.toString(), data.getJSONObject("relayJournal").toString())
        var requests = 0
        relay.postDue(protocol) { request ->
            requests++
            val plaintext = JSONObject(DeviceEnvelope.open(JSONObject(request.json.toString(Charsets.UTF_8)),
                DeviceEnvelope.REQUEST_INFO, "android-aebagbaf", hub, DeviceEnvelope.public(phone).base64url()))
            assertEquals("projection.pull", plaintext.getString("op").removePrefix("phone/1/"))
            val body = plaintext.getJSONObject("body")
            assertEquals(0, body.getInt("cursor"))
            assertEquals(30, body.getInt("window_days"))
        }
        assertEquals(1, requests)
    }

    @Test fun directUploadsWaitForCorrectionsOfRecordsStillInTheMailbox() = runBlocking {
        // Regression: a sentence edit sent directly reached the hub before its recording, which was still in the
        // mailbox, and the hub refused it as an edit of a deleted recording.
        val journal = journal()
        assertEquals(emptySet<String>(), journal.directUploadHolds { fail("No mailbox upload to look up"); emptySet() })
        val batch = listOf("recording-1" to JSONObject().put("body", "虚构录音"))
        val upload = requireNotNull(relayUpload(protocol, batch, DEFAULT_MESSAGE_BYTES))
        try {
            RelayExchange(protocol, journal, fake.client(), { _, _ -> fail() }, waitMillis = 0)
                .sendWrite("ingest", upload.request, listOf("recording-1"))
            fail("Expected outstanding delivery")
        } catch (_: RelayWaiting) { }
        val corrections = mapOf("recording-1" to setOf("edit-1", "edit-of-edit-1"))
        assertEquals(setOf("recording-1", "edit-1", "edit-of-edit-1"),
            journal.directUploadHolds { ids -> ids.flatMap { corrections[it].orEmpty() }.toSet() })
    }

    @Test fun pendingBatchesSurviveRestartWithoutRepackingAndExpireWithNewNonce() = runBlocking {
        val batch = listOf("record-1" to JSONObject().put("body", "虚构录音"))
        suspend fun depositUnconfirmed(journal: RelayJournal) {
            val eligible = batch.filterNot { it.first in journal.inFlight("ingest") }
            if (eligible.isEmpty()) return
            val upload = requireNotNull(relayUpload(protocol, eligible, DEFAULT_MESSAGE_BYTES))
            try {
                RelayExchange(protocol, journal, fake.client(), { _, _ -> fail() }, waitMillis = 0)
                    .sendWrite("ingest", upload.request, eligible.map { it.first })
                fail("Expected outstanding delivery")
            } catch (_: RelayWaiting) { }
        }
        depositUnconfirmed(journal())
        assertEquals(1, fake.puts.size)
        now += 86_399_999
        val resumed = journal()
        resumed.prune()
        depositUnconfirmed(resumed)
        assertEquals(setOf("record-1"), resumed.inFlight("ingest"))
        assertEquals(1, fake.puts.size)

        now++
        val expired = journal()
        expired.prune()
        depositUnconfirmed(expired)
        assertEquals(2, fake.puts.size)
        assertNotEquals(fake.puts[0], fake.puts[1])
    }

    @Test fun singleIngestRefusalsSettleOnceWhetherCollectedImmediatelyOrOnDrain() = runBlocking {
        for (status in listOf(400, 403, 409)) for (delayed in listOf(false, true)) {
            val record = "fixture-line-$status-$delayed"
            val journal = journal()
            val request = protocol.request("ingest", JSONObject())
            val rejection = JSONObject().put("index", 0).put("status", status)
                .put("errors", JSONArray(listOf("fixture rejection")))
            if (status == 409) rejection.put("conflict", JSONObject().put("current_text", JSONObject.NULL))
            val body = JSONObject().put("accepted", 0).put("duplicates", 0).put("rejected", JSONArray(listOf(rejection)))
            val wire = seal(request.nonce, JSONObject().put("status", status).put("body", body))
            fake.onPut = { nonce, _ -> if (!delayed) fake.down[nonce] = wire }
            val sending = mutableSetOf(record)
            var receipts = 0
            val exchange = RelayExchange(protocol, journal, fake.client(), { delivery, reply ->
                receipts++
                assertEquals(listOf(record), delivery.ids)
                assertEquals(mapOf(0 to "fixture rejection"), uploadReceipt(reply, delivery.ids.size))
                assertEquals(rejection.toString(), reply.getJSONArray("rejected").getJSONObject(0).toString())
                sending.removeAll(delivery.ids.toSet())
            }, waitMillis = if (delayed) 0 else 100)
            if (delayed) {
                try { exchange.sendWrite("ingest", request, listOf(record)); fail("Expected a delayed reply") }
                catch (_: RelayWaiting) {}
                fake.down[request.nonce] = wire
            } else exchange.sendWrite("ingest", request, listOf(record))
            exchange.drain()
            exchange.drain()
            assertEquals(1, receipts)
            assertTrue(sending.isEmpty())
            assertTrue(journal.deliveries().isEmpty())
        }
    }

    @Test fun delayedReceiptsFinishDeleteAndReleaseFailedIngestForRetry() = runBlocking {
        val journal = journal()
        val ingest = protocol.request("ingest", JSONObject())
        val delete = protocol.request("delete", JSONObject())
        val applied = mutableListOf<String>()
        val exchange = RelayExchange(protocol, journal, fake.client(), { delivery, body ->
            assertEquals("delete", delivery.op)
            assertEquals(1, body.getInt("deleted"))
            applied += delivery.ids
        }, waitMillis = 0)
        for ((op, request, record) in listOf(Triple("ingest", ingest, "put-id"), Triple("delete", delete, "delete-id"))) {
            try { exchange.sendWrite(op, request, listOf(record)); fail() } catch (_: RelayWaiting) { }
        }
        fake.down[ingest.nonce] = seal(ingest.nonce, JSONObject().put("status", 503).put("body", JSONObject()))
        fake.down[delete.nonce] = seal(delete.nonce, JSONObject().put("status", 200).put("body", JSONObject().put("deleted", 1)))
        exchange.drain()
        assertEquals(listOf("delete-id"), applied)
        assertTrue(journal.deliveries().isEmpty())
        assertEquals(setOf(ingest.nonce, delete.nonce), fake.deleted.toSet())
        val redo = protocol.request("ingest", JSONObject())
        try { exchange.sendWrite("ingest", redo, listOf("put-id")); fail() } catch (_: RelayWaiting) { }
        assertNotEquals(ingest.nonce, redo.nonce)
    }

    @Test fun retainsAnUnansweredPullAndReusesItsReplyAcrossRounds() = runBlocking {
        val journal = journal()
        val first = RelayExchange(protocol, journal, fake.client(), { _, _ -> fail() }, waitMillis = 0)
        repeat(2) {
            try { first.send("sync", JSONObject().put("cursor", 0)); fail() } catch (_: RelayWaiting) { }
        }
        val nonce = fake.puts.single()
        fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", JSONObject().put("cursor", 0)))
        val resumed = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() }, waitMillis = 0)
        resumed.drain()
        assertEquals(0, resumed.send("sync", JSONObject().put("cursor", 0)).getInt("cursor"))
        assertEquals(listOf(nonce), fake.puts)
    }

    @Test fun relayOnlyRetriesASummaryThatIsStillEligible() = runBlocking {
        val op = "conversations.put"
        val original = JSONObject().put("summarizing", true).put("summaries", JSONArray().put("fixture summary"))
        val restricted = JSONObject().put("summarizing", true).put("summaries", JSONArray())
        val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() }, waitMillis = 0)
        fake.onPut = { _, _ -> throw IOException("Synthetic interrupted post") }
        assertThrows(IOException::class.java) { runBlocking { exchange.send(op, original) } }
        val stale = journal().deliveries().single().nonce

        val posted = mutableListOf<String>()
        fake.onPut = { nonce, wire ->
            val plain = DeviceEnvelope.open(JSONObject(wire.toString(Charsets.UTF_8)), DeviceEnvelope.REQUEST_INFO,
                "android-aebagbaf", hub, DeviceEnvelope.public(phone).base64url())
            assertEquals(restricted.toString(), JSONObject(plain).getJSONObject("body").toString())
            posted += nonce
        }
        val resumed = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() }, waitMillis = 0)
        repeat(2) { assertThrows(RelayWaiting::class.java) { runBlocking { resumed.send(op, restricted) } } }
        assertNotEquals(stale, posted.single())
        assertNull(journal().delivery(config.down, stale))
    }

    @Test fun aCompletedAliasCannotAcknowledgeAnotherParticipantAfterRestart() = runBlocking {
        val first = JSONObject().put("record_id", id(1)).put("line_index", 0).put("alias_revision", id(3))
        val second = JSONObject().put("record_id", id(1)).put("line_index", 1).put("alias_revision", id(4))
        fake.onPut = { nonce, wire ->
            val sent = openRequest(wire).getJSONObject("body")
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200)
                .put("body", JSONObject().put("alias_revision", sent.getString("alias_revision"))))
        }
        suspend fun write(body: JSONObject): String {
            val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
            return exchange.send("conversation.alias.set", body).getString("alias_revision")
        }
        assertEquals(id(3), write(first))
        // A later operation was interrupted. Reuse the authenticated reply only for this exact write.
        assertEquals(id(3), write(JSONObject(first.toString())))
        assertEquals(1, fake.puts.size)
        assertEquals(id(4), write(second))
        assertEquals(2, fake.puts.distinct().size)
    }

    @Test fun aNewCleanupMustNotReuseAPreviousReceiptAfterInvalidation() = runBlocking {
        val confirmed = mutableListOf<String>()
        fake.onPut = { nonce, wire ->
            val sent = openRequest(wire).getJSONObject("body")
            confirmed += sent.getJSONArray("deleted").getString(0)
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200)
                .put("body", JSONObject().put("acknowledged", true)))
        }
        suspend fun confirm(ref: String) {
            val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
            assertTrue(exchange.send("audio.sync.ack", ExplicitCleanup(null, listOf(ref)).ack()).getBoolean("acknowledged"))
        }
        confirm("fixture-a")
        confirm("fixture-a")
        journal().withdrawSegmentVersions(setOf("fixture-record"))
        confirm("fixture-b")
        assertEquals(listOf("fixture-a", "fixture-b"), confirmed)
    }

    @Test fun anInterruptedMailboxReadReplaysTheUnacknowledgedAudioPageBeforeConfirmingLaterEdits() = runBlocking {
        val scan = RecordingReadAhead()
        val reads = mutableListOf<Int>()
        val acks = mutableListOf<Int>()
        val changes = mutableListOf<String>()
        var ready = false
        val failure = IOException("fixture: interrupted second page")
        fake.onPut = { nonce, wire ->
            val request = openRequest(wire)
            val cursor = request.getJSONObject("body").getInt("cursor")
            val result = when (val op = request.getString("op").removePrefix("phone/1/")) {
                "sync" -> {
                    reads += cursor
                    if (reads.size == 2) throw failure
                    val row = when (cursor) {
                        0 -> JSONObject().put("kind", "delete").put("id", "waiting")
                        1 -> JSONObject().put("kind", "correction")
                            .put("record", JSONObject().put("id", "revision").put("corrects", "independent"))
                        else -> error("Unexpected cursor")
                    }
                    JSONObject().put("cursor", cursor + 1).put("more", cursor == 0)
                        .put("changes", JSONArray().put(row.put("seq", cursor + 1)))
                }
                "sync.ack" -> JSONObject().put("ok", true).also { acks += cursor }
                else -> error(op)
            }
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", result))
        }
        suspend fun round() {
            val disk = journal()
            val relay = RelayExchange(protocol, disk, fake.client(), { delivery, reply ->
                assertEquals("sync", delivery.op)
                assertEquals(reply.getLong("cursor"), checkNotNull(delivery.cursor) + 1)
            })
            pullRecordingChanges({ op, body -> relay.send(op, body) }, defer = { false }, withdraw = {},
                deferredAudio = { if (ready) emptySet() else setOf("waiting") }, readAhead = scan) { page ->
                for (change in page) changes += when (change) {
                    is RecordChange.Delete -> change.id
                    is RecordChange.Correction -> change.record.getString("id")
                    else -> error("Unexpected change")
                }
            }
            disk.finishRound()
        }
        assertSame(failure, runCatching { round() }.exceptionOrNull())
        assertEquals(setOf("waiting"), scan.held)
        assertTrue(changes.isEmpty())
        round()
        assertEquals(listOf(0, 1, 1), reads)
        assertEquals(listOf("revision"), changes)
        assertTrue(acks.isEmpty())
        ready = true
        round()
        assertEquals(listOf("revision", "waiting", "revision"), changes)
        assertEquals(listOf(1, 2), acks)
        assertTrue(scan.held.isEmpty())
        assertTrue(journal().deliveries().isEmpty())
    }

    @Test fun aCursorReceiptCannotConfirmAnAdditionalChangeKindAfterUpgrade() = runBlocking {
        val oldPage = JSONObject().put("cursor", 12).put("summary_exclusions", true)
        val previous = protocol.request("sync.ack", oldPage)
        val disk = journal()
        disk.track(config.down, previous, "sync.ack", emptyList(), 12)
        val reply = JSONObject().put("status", 200).put("body", JSONObject().put("ok", true))
        disk.complete(previous.nonce, reply)
        fake.onPut = { nonce, wire ->
            assertEquals(1, openRequest(wire).getJSONObject("body").getInt("participant_aliases"))
            fake.down[nonce] = seal(nonce, reply)
        }
        val nextPage = oldPage.put("participant_aliases", 1)
        repeat(2) {
            val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
            assertTrue(exchange.send("sync.ack", nextPage).getBoolean("ok"))
        }
        assertEquals(1, fake.puts.size)
    }

    @Test fun oldComputerPausesSyncAndUpgradeRetriesTheUnacknowledgedRequest() = runBlocking {
        val sample = JSONObject(java.io.File("../../schema/fixtures/phone-sync-version.json").readText())
        for (op in listOf("sync", "ingest", "pair")) {
            val request = protocol.request(op, JSONObject())
            assertEquals(sample.getString(op), openRequest(request.json).getString("op"))
            val error = runCatching { protocol.response(op, sample.getJSONObject(if (op == "pair") "oldPair" else "oldHub")) }.exceptionOrNull()
            assertEquals(SyncError.UPDATE_REQUIRED, syncError(requireNotNull(error), op == "pair"))
        }
        fun exchange() = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
        val old = DeviceEnvelope.request("android-aebagbaf", hubKey, phone, "ingest", JSONObject())
        journal().track(config.down, old, "ingest", listOf("queued-record"), null)
        fake.down[old.nonce] = seal(old.nonce, sample.getJSONObject("oldPhone"))
        exchange().drain()
        assertNull(journal().delivery(config.down, old.nonce))
        fake.onPut = { nonce, _ -> fake.down[nonce] = seal(nonce, sample.getJSONObject("oldHub")) }
        val failure = runCatching { exchange().send("sync") }.exceptionOrNull()
        assertEquals(SyncError.UPDATE_REQUIRED, syncError(requireNotNull(failure)))
        fake.onPut = { nonce, _ -> fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", JSONObject().put("cursor", 12))) }
        assertEquals(12, exchange().send("sync").getInt("cursor"))
        assertEquals(2, fake.puts.size)
    }

    @Test fun repeatingTheSameSummaryUploadReusesItsReply() = runBlocking {
        fake.onPut = { nonce, _ ->
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", JSONObject().put("saved", 1)))
        }
        val body = JSONObject().put("summarizing", true).put("summaries", JSONArray().put("fixture summary"))
        repeat(2) {
            val exchange = RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
            assertEquals(1, exchange.send("conversations.put", JSONObject(body.toString())).getInt("saved"))
        }
        assertEquals(1, fake.puts.size)
    }

    @Test fun authenticatedMoveReplacesConfigAndUnknownMailIsDeleted() {
        val moved = config.copy(url = "https://second.example.test", down = id(4))
        fake.down[id(5)] = seal(id(5), JSONObject().put("kind", "relay.moved").put("relay", moved.json()))
        fake.down[id(6)] = seal(id(6), JSONObject().put("status", 200).put("body", JSONObject()))
        val journal = journal()
        RelayExchange(protocol, journal, fake.client(), { _, _ -> fail() }).drain()
        assertEquals(moved, journal().active)
        assertEquals(setOf(id(5), id(6)), fake.deleted.toSet())
    }

    @Test fun bothAuthFailuresDisableMailboxUntilDirectRefresh() {
        for (status in listOf(401, 403)) {
            val journal = journal(state)
            fake.denied = status
            val error = assertThrows(RelayStatus::class.java) {
                journal.useMailbox(config) { RelayExchange(protocol, journal, fake.client(), { _, _ -> fail() }).drain() }
            }
            assertEquals(status, error.status)
            assertTrue(journal().disabled)
            assertEquals(config, journal().active)
            journal.config(config)
            assertFalse(journal().disabled)
        }
    }

    @Test fun splitsTheSealedEnvelopeUsingTheActualMailboxLimit() {
        val records = (1..4).map { "record-$it" to JSONObject().put("body", "字".repeat(100_000)) }
        val client = fake.client()
        val upload = requireNotNull(relayUpload(protocol, records, client.messageBytes))
        assertEquals(2, upload.count)
        assertTrue(upload.request.json.size <= DEFAULT_MESSAGE_BYTES)
        assertNull(relayUpload(protocol, records.take(1), 300_000))
        assertTrue(requireNotNull(relayUpload(protocol, records.drop(upload.count), client.messageBytes))
            .request.json.size <= DEFAULT_MESSAGE_BYTES)
    }

    @Test fun rejectsCleartextAndCredentialBearingUrls() {
        for (url in listOf("http://relay.example.test", "https://person@relay.example.test", "https://relay.example.test?token=1")) {
            assertThrows(IllegalArgumentException::class.java) { RelayConfig.parse(config.json().put("url", url)) }
        }
        for (url in listOf("http://127.0.0.1:8080", "http://localhost:8080", "https://relay.example.test/prefix")) {
            assertEquals(url, RelayConfig.parse(config.json().put("url", "$url/")).url)
        }
    }

    @Test fun pairingUsesTemporaryCredentialsAndSavesThePermanentConfigBeforeDelete() = runBlocking {
        val permanent = config.copy(down = id(7))
        val invite = Invitation("fixture-hub", "测试 Mac", hubKey, id(8), emptyList(), Instant.now().plusSeconds(30), config)
        fake.onPut = { nonce, wire ->
            val request = JSONObject(DeviceEnvelope.open(JSONObject(wire.toString(Charsets.UTF_8)),
                DeviceEnvelope.REQUEST_INFO, "", hub, null))
            assertEquals("pair", request.getString("op").removePrefix("phone/1/"))
            assertEquals(nonce, request.getString("nonce"))
            val body = JSONObject().put("device_id", "android-aebagbaf").put("hub_id", invite.hubId).put("relay", permanent.json())
            fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", body))
        }
        RelayPairRequest(invite, phone, "测试手机").pair(fake.client()) { result ->
            assertTrue(fake.deleted.isEmpty())
            assertEquals(permanent, result.relay)
        }
        assertEquals(fake.puts, fake.deleted)
    }

    @Test fun failedRelayPutLetsTheNextPairingTryDiscoverTheMacAgain() = runBlocking {
        val invite = Invitation("fixture-hub", "Mac", hubKey, id(8), emptyList(), Instant.now().plusSeconds(30), config)
        val request = RelayPairRequest(invite, phone, "Phone")
        val discoveryFailure = IOException("Synthetic direct discovery result")
        var discoveryAttempts = 0
        suspend fun pair(pending: RelayPairRequest?, findMac: suspend () -> String) =
            pairWithAvailableTransport(invite, phone, "Phone", findMac = {
                discoveryAttempts++
                findMac()
            }, pendingRelay = pending, relayRequest = { request }, relayHttp = fake.http) { _, _ ->
                fail("No pairing reply was sent")
            }

        fake.onPut = { _, _ -> throw IOException("Synthetic relay delivery failure") }
        val first = runCatching { pair(null) { throw MacUnavailable(false) } }
        assertEquals("Synthetic relay delivery failure", first.exceptionOrNull()?.message)
        assertEquals(1, fake.puts.size)

        val retry = runCatching { pair(request) { throw discoveryFailure } }
        assertSame(discoveryFailure, retry.exceptionOrNull())
        assertEquals(2, discoveryAttempts)
        assertEquals(1, fake.puts.size)
    }

    @Test fun pairingTimeoutAndCancellationCanResumeTheSameInvitation() = runBlocking {
        val invite = Invitation("fixture-hub", "Mac", hubKey, id(8), emptyList(), Instant.now().plusSeconds(30), config)
        val request = RelayPairRequest(invite, phone, "Phone")
        val timedOut = runCatching { request.pair(fake.client(), waitMillis = 20) { fail("No reply yet") } }
        assertTrue(timedOut.exceptionOrNull() is RelayPairTimedOut)
        assertEquals(SyncError.PAIR_TIMED_OUT, syncError(timedOut.exceptionOrNull()!!, pairing = true))

        val waiting = CompletableDeferred<Unit>()
        val cancelled = launch { request.pair(fake.client(), onRelayWaiting = { waiting.complete(Unit) }) { fail("Cancelled") } }
        waiting.await()
        cancelled.cancelAndJoin()
        assertTrue(cancelled.isCancelled)
        assertEquals(1, fake.puts.size)

        val nonce = fake.puts.single()
        val body = JSONObject().put("device_id", "android-aebagbaf").put("hub_id", invite.hubId).put("relay", config.json())
        fake.down[nonce] = seal(nonce, JSONObject().put("status", 200).put("body", body))
        pairWithAvailableTransport(invite, phone, "Phone", findMac = { error("Relay receipt is already pending") },
            pendingRelay = request, relayHttp = fake.http) { paired, origin ->
            assertEquals("android-aebagbaf", paired.id)
            assertNull(origin)
        }
        assertEquals(listOf(nonce), fake.puts)
    }

    @Test fun ambiguousPutResumesWithSameNonceAfterRestart() = runBlocking {
        val request = protocol.request("ingest", JSONObject())
        fake.onPut = { _, _ -> throw IOException("合成断线") }
        try {
            RelayExchange(protocol, journal(), fake.client(), { _, _ -> fail() })
                .sendWrite("ingest", request, listOf("record-1"))
            fail()
        } catch (_: IOException) { }
        fake.onPut = { nonce, _ -> fake.down[nonce] = seal(nonce, receipt()) }
        val resumed = journal()
        val exchange = RelayExchange(protocol, resumed, fake.client(), { delivery, _ ->
            assertEquals(listOf("record-1"), delivery.ids)
        })
        exchange.drain()
        exchange.resumeWrites()
        assertEquals(listOf(request.nonce, request.nonce), fake.puts)
        assertTrue(resumed.deliveries().isEmpty())
    }

    @Test fun directFirstSummaryUploadUsesTheAnnouncedLimit() = runBlocking {
        firstSummaryUploadUsesTheAnnouncedLimit(relay = false)
    }

    @Test fun relayFirstSummaryUploadUsesTheAnnouncedLimit() = runBlocking {
        firstSummaryUploadUsesTheAnnouncedLimit(relay = true)
    }

    @Test fun directHubDowngradeRetriesARejectedSummaryAtFivePoints() = runBlocking {
        hubDowngradeRetriesARejectedSummaryAtFivePoints(relay = false)
    }

    @Test fun relayHubDowngradeRetriesARejectedSummaryAtFivePoints() = runBlocking {
        hubDowngradeRetriesARejectedSummaryAtFivePoints(relay = true)
    }

    private suspend fun firstSummaryUploadUsesTheAnnouncedLimit(relay: Boolean) {
        val round = SummaryRound(relay, announcedLimit = 7)
        round.sync()

        assertEquals(listOf("conversations", "conversations.put"), round.requests)
        assertEquals(listOf(7), round.sentPoints)
        assertEquals(7, round.savedConnection?.summaryUploadPointLimit())
        assertFalse(round.pending)
    }

    private suspend fun hubDowngradeRetriesARejectedSummaryAtFivePoints(relay: Boolean) {
        val round = SummaryRound(relay, announcedLimit = null)
        round.connection.learnSummaryPointLimit(JSONObject().put("summary_max_points", 7))
        val rejected = runCatching { round.upload(round.send) }.exceptionOrNull() as DeviceStatus
        assertEquals(400, rejected.status)
        assertTrue(round.pending)

        round.sync()

        assertEquals(listOf("conversations.put", "conversations", "conversations.put"), round.requests)
        assertEquals(listOf(7, 5), round.sentPoints)
        val persisted = requireNotNull(round.savedConnection)
        assertFalse(persisted.has("summary_max_points"))
        assertEquals(5, persisted.summaryUploadPointLimit())
        assertFalse(round.pending)
    }

    private inner class SummaryRound(private val relay: Boolean, private val announcedLimit: Int?) {
        val connection = JSONObject().put("hub", "fixture-hub").put("device", "android-aebagbaf")
        private val summary = ConversationSummary("fixture-record", listOf("fixture-record"), 0, 1,
            "Museum inventory", "The inventory date is set.", List(7) { "Decision ${it + 1}" },
            List(7) { listOf(ConversationPointSource("fixture-record", "fixture-record", it)) })
        var savedConnection: JSONObject? = null
        var pending = true
            private set
        val requests = mutableListOf<String>()
        val sentPoints = mutableListOf<Int>()
        val send: suspend (String, JSONObject) -> JSONObject = if (relay) {
            fake.onPut = { nonce, wire -> fake.down[nonce] = seal(nonce, reply(openRequest(wire))) }
            // Keep the journal across the failed upload and the retry to exercise the cached 400.
            RelayExchange(protocol, RelayJournal(connection, {}), fake.client(), { _, _ -> fail("Unexpected receipt") })::send
        } else {
            DeviceClient(hubKey, phone, { wire ->
                val request = openRequest(wire)
                DeviceHttpReply(200, seal(request.getString("nonce"), reply(request)))
            }, "android-aebagbaf")::send
        }

        suspend fun sync() = syncSummaryOperations(connection, JSONObject().put("from", 0).put("to", now), send, relay,
            saveLimit = { savedConnection = JSONObject(connection.toString()) },
            receiveSummaries = { assertEquals(0, it.getJSONArray("conversations").length()) },
            uploadSummaries = { _, request -> upload(request) },
        )

        suspend fun upload(request: suspend (String, JSONObject) -> JSONObject) {
            val summaries = if (pending) listOf(summary) else emptyList()
            val reply = request("conversations.put", summaryUploadBody(connection, true, summaries))
            if (summary.id in reply.getJSONArray("saved").strings()) pending = false
        }

        private fun reply(request: JSONObject): JSONObject {
            val operation = request.getString("op").removePrefix("phone/1/").also(requests::add)
            val body = when (operation) {
                "conversations" -> JSONObject().put("conversations", JSONArray())
                "conversations.put" -> {
                    val uploaded = request.getJSONObject("body").getJSONArray("summaries").getJSONObject(0)
                    val points = uploaded.getJSONArray("points").strings()
                    sentPoints += points.size
                    assertEquals(summary.points.take(points.size), points)
                    val sources = uploaded.getJSONArray("point_sources")
                    assertEquals((0 until points.size).toList(), List(sources.length()) {
                        sources.getJSONArray(it).getJSONObject(0).getInt("line_index")
                    })
                    if (points.size > (announcedLimit ?: 5)) return JSONObject().put("status", 400)
                    JSONObject().put("saved", JSONArray(listOf(summary.id))).put("stale", JSONArray())
                }
                else -> error("Unexpected summary operation $operation")
            }
            body.put("summary_max_points", announcedLimit)
            return JSONObject().put("status", 200).put("body", body)
        }
    }

    private fun id(value: Int) = ByteArray(16) { value.toByte() }.base64url()

    private fun receipt() = JSONObject("""{"status":200,"body":{"accepted":1,"duplicates":0,"rejected":[]}}""")

    private fun seal(nonce: String, message: JSONObject): ByteArray {
        val hpke = HPKE(HPKE.mode_auth, HPKE.kem_X25519_SHA256, HPKE.kdf_HKDF_SHA256, HPKE.aead_AES_GCM128)
        val publicKey = hpke.deserializePublicKey(DeviceEnvelope.public(phone))
        val (ct, enc) = hpke.seal(publicKey, DeviceEnvelope.RESPONSE_INFO.toByteArray(), nonce.toByteArray(),
            message.toString().toByteArray(), null, null, hub)
        return JSONObject().put("v", 1).put("enc", enc.base64url()).put("ct", ct.base64url()).toString().toByteArray()
    }

    private inner class FakeMailbox {
        val down = linkedMapOf<String, ByteArray>()
        val puts = mutableListOf<String>()
        val deleted = mutableListOf<String>()
        val calls = mutableListOf<String>()
        var denied: Int? = null
        var onPut: (String, ByteArray) -> Unit = { _, _ -> }

        fun client() = RelayMailbox(config, http = http)

        val http: RelayHttp = { method, url, token, payload, _, _ ->
            assertTrue(url.startsWith(config.url))
            val path = url.removePrefix(config.url)
            calls += if (method == "GET" && "?" in path) "list" else method
            if (path == "/v1/hello") {
                assertNull(token)
                DeviceHttpReply(200, """{"tacit_relay":1,"limits":{"message_bytes":1048576}}""".toByteArray())
            } else {
                assertEquals(config.token, token)
                val prefix = "/v1/spaces/${config.space}/boxes"
                val nonce = path.substringAfterLast('/')
                when {
                    denied != null -> DeviceHttpReply(requireNotNull(denied))
                    method == "PUT" -> {
                        assertEquals("$prefix/${config.up}/messages/$nonce", path)
                        puts += nonce
                        onPut(nonce, requireNotNull(payload))
                        DeviceHttpReply(201)
                    }
                    method == "GET" && "?" in path -> {
                        assertEquals("$prefix/${config.down}/messages?after=0&limit=100", path)
                        val list = JSONArray(down.keys.map { JSONObject().put("id", it) })
                        DeviceHttpReply(200, JSONObject().put("messages", list).toString().toByteArray())
                    }
                    method == "GET" -> {
                        assertEquals("$prefix/${config.down}/messages/$nonce", path)
                        down[nonce]?.let { DeviceHttpReply(200, it) } ?: DeviceHttpReply(404)
                    }
                    else -> {
                        assertEquals("DELETE", method)
                        assertEquals("$prefix/${config.down}/messages/$nonce", path)
                        down.remove(nonce)
                        deleted += nonce
                        DeviceHttpReply(200)
                    }
                }
            }
        }
    }
}
