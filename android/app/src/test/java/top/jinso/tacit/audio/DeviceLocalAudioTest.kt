package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.sync.ExplicitCleanup
import top.jinso.tacit.sync.pendingSeed
import java.io.File
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.spec.SecretKeySpec

/** Block 2 cases of schema/fixtures/device-local-audio.json, read from the shared file. */
class DeviceLocalAudioTest {
    @get:Rule val temp = TemporaryFolder()

    private val fixture = JSONObject(File("../../schema/fixtures/device-local-audio.json").readText())
    private val wire = fixture.getJSONObject("wire")
    private val cases = fixture.getJSONArray("cases").objects().associateBy { it.getString("id") }
    private val seedA = wire.getJSONObject("pairSeed").getJSONObject("initial_voiceprint").voiceprint()
    /** As the fixture describes it: seedA with its first two dimensions swapped, threshold 0.73. */
    private val seedB = Voiceprint(seedA.vector.copyOf().also { val first = it[0]; it[0] = it[1]; it[1] = first }, 0.73)
    private fun named(name: String?): Voiceprint? = when (name) { null -> null; "seedA" -> seedA; "seedB" -> seedB; else -> error(name) }
    private fun case(id: String) = cases.getValue(id)
    private val now = System.currentTimeMillis()
    private fun daysAgo(days: Int) = now - days * DAY - 60_000

    private class Settings(var days: Int, var version: Int = 0) : LocalAudioSettings {
        var failVersionWrites = 0
        override var retentionDays: Int
            get() = days
            set(value) { days = value }
        override var localAudioVersion: Int
            get() = version
            set(value) { if (failVersionWrites-- > 0) error("synthetic crash before the completion marker"); version = value }
    }

    /** Counts what migration must never do. Every other call goes to the real encrypted store. */
    private class Watched(val inner: EncryptedAudioStore) : AudioStore by inner {
        var prunes = 0
        override fun prune(days: Int) { prunes++; inner.prune(days) }
    }

    private var initialized = false
    private lateinit var dir: File
    private val key: (File) -> SecretKeySpec = { SecretKeySpec(ByteArray(32) { 7 }, "AES") }
    /** A new instance reads everything from disk again, like a process restart. */
    private fun openStore(fresh: Boolean = false): EncryptedAudioStore {
        if (fresh) dir = temp.newFolder()
        return EncryptedAudioStore(dir, key) { initialized }
    }
    private val far by lazy { Voiceprint(FloatArray(seedA.vector.size) { -seedA.vector[it] }, 0.5) }

    private fun EncryptedAudioStore.clip(start: Long, conversation: String? = null, speaker: String? = null): String {
        val id = add(ShortArray(SAMPLE_RATE) { 1 }, start)
        val clip = clips().single { it.audioClipId() == id }
        if (conversation != null) clip.put("conversation", conversation)
        if (speaker != null) clip.put("analyzed", true).put("utterances", JSONArray().put(JSONObject()
            .put("start", 0).put("length", SAMPLE_RATE).put("speaker", speaker)))
        saveClip(clip)
        return id
    }

    private fun AudioStore.voice(id: String, print: Voiceprint, me: Boolean = false, notMe: Boolean = false) {
        val voice = JSONObject().put("id", id).putVector("vector", print.vector).put("seconds", 60.0).put("segments", 3)
            .put("order", 0).put("conversations", JSONArray()).put("me", me)
        if (notMe) voice.put("notMe", true)
        index.getJSONArray("speakers").put(voice)
        saveSpeakers(listOf(voice))
    }

    /** The phone's "me": its stored print, or else the vector of the voice confirmed on the phone. */
    private fun AudioStore.localVoice(): FloatArray? = localVoiceprint()?.vector
        ?: speakers().firstOrNull { it.optBoolean("me") && !it.optBoolean("ignored") }?.vectorOrNull("vector")

    private fun assertVoice(expected: Voiceprint?, store: AudioStore) {
        if (expected == null) assertNull(store.localVoice()) else assertArrayEquals(expected.vector, store.localVoice(), 0f)
    }

    private fun migrate(store: AudioStore, settings: Settings, cache: LegacyAudioCache?, retired: MutableList<Unit> = mutableListOf()) =
        migrateLocalAudio(store, settings, legacy = { cache ?: LegacyAudioCache(null, null, paired = false) }) { retired += Unit }

    @Test fun firstPairRecoverImportsTheOriginalReceiptOnce() {
        val case = case("first-pair-recover")
        val store = UntranscribedConversationTest.FakeAudioStore()
        assertTrue(case.getJSONObject("initial").isNull("localVoice"))
        val receipt = named(case.getJSONObject("initial").getString("hubVoice"))
        var imports = 0
        // The first receipt was lost; recovery returns the same stored receipt even after the hub changed to seedB.
        repeat(2) { if (store.acceptInitialVoiceprint(receipt)) imports++ }
        if (store.acceptInitialVoiceprint(seedB)) imports++
        store.reload()
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getInt("imports"), imports)
        assertVoice(named(expect.getString("localVoice")), store)
    }

    @Test fun legacyReceiptAndNullSeedEndTheChanceAndLaterPrintsNeverArrive() {
        for (id in listOf("legacy-no-seed", "null-no-late-seed")) {
            val store = UntranscribedConversationTest.FakeAudioStore()
            assertFalse(store.acceptInitialVoiceprint(null))
            assertFalse(store.acceptInitialVoiceprint(null)) // replayed receipt
            // A computer enrolling or a v1 sync offering a print later is never a seed.
            assertFalse(store.acceptInitialVoiceprint(seedA))
            assertFalse(store.acceptInitialVoiceprint(seedB))
            val expect = case(id).getJSONObject("expect")
            assertTrue(expect.isNull("localVoice"))
            assertVoice(null, store)
            assertEquals("local", expect.getString("confirmation"))
            assertFalse(id, store.hasLocalVoice())
        }
    }

    @Test fun aStoredVoiceprintAloneMakesClearAllAvailable() {
        initialized = true
        val store = openStore(fresh = true)
        assertTrue(store.acceptInitialVoiceprint(seedA))
        val reopened = openStore()
        assertTrue(reopened.clips().isEmpty())
        assertTrue(reopened.speakers().isEmpty())
        val queries = AudioQueries(reopened, AudioLedger(reopened), { 7 }, { emptySet() })

        val usage = queries.storageUsage()
        assertEquals(0, usage.clips)
        assertTrue(usage.hasVoiceprints)
        assertTrue(usage.canClear)

        reopened.clear()
        assertFalse(queries.storageUsage().canClear)
    }

    @Test fun removalDuringAFailedUpgradeStillEndsTheSeedChance() {
        val settings = Settings(7)
        val connection = JSONObject().put("hub", "fixture-hub").put("device", "android-aaaaaaaa")
        val store = openStore(fresh = true)
        val unavailable = object : AudioStore by store {
            override fun save(vararg clips: JSONObject) = error("synthetic storage failure")
        }
        fun initialize(audio: AudioStore) = initializeLocalAudio(audio, settings, { connection }, {}, {})
        assertThrows(IllegalStateException::class.java) { initialize(unavailable) }
        assertFalse(store.localVoiceSettled())
        assertEquals(0, settings.version)

        connection.put("removed", true)
        val reopened = openStore()
        initialize(reopened)

        assertTrue(reopened.localVoiceSettled())
        assertFalse(reopened.acceptInitialVoiceprint(seedA))
    }

    @Test fun coldStartConsumesTheSavedPairingReceiptWithoutSync() {
        for (seed in listOf(seedA, null)) {
            val settings = Settings(7, version = LOCAL_AUDIO_VERSION)
            val pairing = JSONObject().put("hub", "fixture-hub").put("device", "android-aaaaaaaa")
                .put("pendingSeed", pendingSeed(seed))
            val store = openStore(fresh = true)
            fun initialize(audio: AudioStore) = initializeLocalAudio(audio, settings, { pairing }, {}, { it.remove("pendingSeed") })
            assertFalse(store.localVoiceSettled())
            val unavailable = object : AudioStore by store {
                override fun save(vararg clips: JSONObject) = error("synthetic storage failure")
            }
            assertThrows(IllegalStateException::class.java) { initialize(unavailable) }
            assertTrue("The receipt must survive a failed write", pairing.has("pendingSeed"))
            initialize(openStore())

            assertFalse(pairing.has("pendingSeed"))
            val reopened = openStore()
            assertTrue(reopened.localVoiceSettled())
            assertVoice(seed, reopened)
            assertFalse(reopened.acceptInitialVoiceprint(seedB))
        }
    }

    @Test fun phoneVoiceAndRejectionsWinOverEveryPairing() {
        val case = case("keep-local")
        val initial = case.getJSONObject("initial")
        val store = UntranscribedConversationTest.FakeAudioStore()
        store.voice("phone-me", named(initial.getString("localVoice"))!!, me = true)
        for (rejected in initial.getJSONArray("rejected").strings()) store.voice(rejected, seedA, notMe = true)
        assertFalse(store.acceptInitialVoiceprint(seedA)) // pairSeed
        assertFalse(store.acceptInitialVoiceprint(seedA)) // another hub after disconnecting
        store.reload()
        val expect = case.getJSONObject("expect")
        assertVoice(named(expect.getString("localVoice")), store)
        assertEquals(expect.getJSONArray("rejected").strings(),
            store.speakers().filter { it.optBoolean("notMe") }.map { it.getString("id") })
        assertFalse(isMeSpeaker(store.speakers().single { it.getString("id") == "speaker-x" }, store.localVoiceprint()))
    }

    @Test fun clearingAllIsFinalAcrossRestartsPairingsAndSync() {
        val case = case("clear-is-final")
        initialized = true
        val store = openStore(fresh = true)
        store.saveLocalVoice(named(case.getJSONObject("initial").getString("localVoice")), settled = false)
        store.clip(now - 60_000)
        store.clear()
        val restarted = openStore()
        assertFalse(restarted.acceptInitialVoiceprint(seedA)) // the same pairing again
        assertFalse(restarted.acceptInitialVoiceprint(seedB)) // another computer
        // A v1 sync reply carrying a voiceprint parses to cleanup only; no path leads its voice to the phone.
        val reply = ExplicitCleanup.parse(JSONObject(wire.getJSONObject("oldSync").getJSONObject("reply").toString())
            .put("voiceprint", wire.getJSONObject("pairSeed").getJSONObject("initial_voiceprint")))
        assertEquals(ExplicitCleanup.parse(wire.getJSONObject("newSync").getJSONObject("reply")), reply)
        val expect = case.getJSONObject("expect")
        assertVoice(null, openStore())
        assertEquals(expect.getJSONArray("clips").length(), openStore().clips().size)
        assertFalse(openStore().hasLocalVoice())
        // The phone can still confirm "me" by hand.
        val again = openStore()
        again.voice("confirmed-by-hand", seedB)
        AudioLedger(again).markMe("confirmed-by-hand")
        assertTrue(openStore().hasLocalVoice())
    }

    @Test fun upgradeKeepsForeverAndOldVoiceThroughACrashBeforeTheMarker() {
        val case = case("migrate-forever")
        val initial = case.getJSONObject("initial")
        initialized = false
        val first = openStore(fresh = true)
        val clips = initial.getJSONArray("clips").strings().associateWith { name ->
            first.clip(if (name == "old") daysAgo(30) else daysAgo(0), speaker = "talk-$name")
        }
        for (rejected in initial.getJSONArray("rejected").strings()) first.voice(rejected, seedB, notMe = true)
        first.index.put("transcripts", JSONArray().put(JSONObject().put("recordId", "record-1").put("clipId", clips.values.first())
            .put("conversationId", "conversation-1").put("start", 0).put("end", 1)
            .put("utterances", JSONArray().put(JSONObject().put("label", 1).put("text", initial.getJSONArray("historicalLabels").getString(0))))))
        first.save()
        val settings = Settings(initial.getInt("phoneDays")).apply { failVersionWrites = 1 }
        val cache = legacyAudioCache(JSONObject().put("retention_days", initial.getInt("effectiveCacheDays"))
            .put("voiceprint", JSONObject().put("vector", JSONArray(named(initial.getString("cachedVoice"))!!.vector.map(Float::toDouble)))
                .put("threshold", named(initial.getString("cachedVoice"))!!.threshold)), paired = true)
        val retired = mutableListOf<Unit>()
        val watched = Watched(openStore())
        assertThrows(IllegalStateException::class.java) { migrate(watched, settings, cache, retired) }
        assertTrue("The cache retires only after the marker", retired.isEmpty())
        assertEquals("Persisted before the crash", 0, settings.days)
        val restarted = Watched(openStore())
        assertTrue(migrate(restarted, settings, cache, retired))
        initialized = true
        assertEquals(1, retired.size)
        assertFalse(migrate(restarted, settings, cache, retired)) // already done; nothing repeats

        // Reading statistics, a legacy sync that still says 1 day, and removal: nothing deletes audio.
        val store = openStore()
        AudioQueries(store, AudioLedger(store), { settings.retentionDays }, { emptySet() }).storageUsage()
        ExplicitCleanup.parse(JSONObject(wire.getJSONObject("noCleanup").toString()).put("retention_days", 1)).let { cleanup ->
            assertTrue(cleanup.isEmpty)
            store.applyExplicitCleanup(null, cleanup.deleted.toSet()) { it }
        }
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getInt("phoneDays"), settings.retentionDays)
        assertVoice(named(expect.getString("localVoice")), openStore())
        assertEquals(expect.getJSONArray("rejected").strings(), openStore().speakers().filter { it.optBoolean("notMe") }.map { it.getString("id") })
        assertEquals(expect.getJSONArray("historicalLabels").getString(0), openStore().transcripts().single()
            .getJSONArray("utterances").getJSONObject(0).getString("text"))
        assertEquals(expect.getJSONArray("clips").length(), openStore().clips().size)
        assertEquals(expect.getInt("migrationPrunes"), watched.prunes + restarted.prunes)
    }

    @Test fun upgradeTakesTheEffectiveLongerPeriodAndKeepsThePhoneVoice() {
        val case = case("migrate-positive")
        val initial = case.getJSONObject("initial")
        initialized = false
        val first = openStore(fresh = true)
        initial.getJSONArray("clipAgeDays").ints().forEach { first.clip(daysAgo(it)) }
        first.voice("phone-me", named(initial.getString("localVoice"))!!, me = true)
        // A voice only the computer's print recognized: it must still be "me" after the upgrade.
        first.voice("print-only", named(initial.getString("cachedVoice"))!!)
        val settings = Settings(initial.getInt("phoneDays"))
        val cached = named(initial.getString("cachedVoice"))!!
        val watched = Watched(openStore())
        assertTrue(migrate(watched, settings, LegacyAudioCache(initial.getInt("effectiveCacheDays"), cached, paired = true)))
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getInt("phoneDays"), settings.retentionDays)
        // The voice confirmed on the phone stays "me", and the print in effect while paired is kept beside it.
        val confirmed = openStore().speakers().single { it.getString("id") == "phone-me" }
        assertArrayEquals(named(expect.getString("localVoice"))!!.vector, confirmed.vectorOrNull("vector"), 0f)
        assertTrue(isMeSpeaker(confirmed, openStore().localVoiceprint()))
        assertArrayEquals(named(expect.getString("print"))!!.vector, openStore().localVoiceprint()!!.vector, 0f)
        assertTrue(isMeSpeaker(openStore().speakers().single { it.getString("id") == "print-only" }, openStore().localVoiceprint()))
        assertEquals(expect.getJSONArray("clipAgeDays").length(), openStore().clips().size)
        assertEquals(expect.getInt("migrationPrunes"), watched.prunes)
        assertFalse("The pairing chance passed while paired", openStore().acceptInitialVoiceprint(seedA))
    }

    @Test fun upgradeWithoutCacheKeepsLocalValuesThroughDisconnect() {
        val case = case("missing-cache")
        val initial = case.getJSONObject("initial")
        initialized = false
        val first = openStore(fresh = true)
        initial.getJSONArray("clipAgeDays").ints().forEach { first.clip(daysAgo(it)) }
        val settings = Settings(initial.getInt("phoneDays"))
        val watched = Watched(openStore())
        assertTrue(initial.isNull("effectiveCacheDays") && initial.isNull("cachedVoice"))
        assertTrue(migrate(watched, settings, legacyAudioCache(null, paired = true)))
        // Disconnecting only removes the connection; the barrier already completed.
        assertFalse(migrate(watched, settings, legacyAudioCache(null, paired = false)))
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getInt("phoneDays"), settings.retentionDays)
        assertEquals(expect.getJSONArray("clipAgeDays").length(), openStore().clips().size)
        assertVoice(null, openStore())
        assertEquals(expect.getInt("migrationPrunes"), watched.prunes)
    }

    @Test fun aNewPhoneStartingUpKeepsItsPairingChance() {
        initialized = false
        val settings = Settings(7)
        assertTrue(migrate(openStore(fresh = true), settings, null))
        assertFalse(openStore().hasLocalVoiceState())
        assertTrue(openStore().acceptInitialVoiceprint(seedA))
        assertVoice(seedA, openStore())
    }

    @Test fun explicitCleanupReplaysToTheSameResultAndIgnoresOldRetention() {
        val case = case("explicit-cleanup-replay")
        val initial = case.getJSONObject("initial")
        initialized = true
        val store = openStore(fresh = true)
        val refs = initial.getJSONArray("clips").objects().associate { clip ->
            clip.getString("ref") to store.clip(Instant.parse(clip.getString("start")).toEpochMilli(), clip.getString("ref"))
        }
        val settings = Settings(initial.getInt("phoneDays"))
        val old = ExplicitCleanup.parse(wire.getJSONObject("oldSync").getJSONObject("reply"))
        store.applyExplicitCleanup(old.cutoff?.toEpochMilli(), old.deleted.toSet()) { it }
        val afterFirst = openStore().clips().map { it.getString("conversation") }
        // The ACK was lost; the same cleanup arrives again through the new request.
        val again = ExplicitCleanup.parse(wire.getJSONObject("newSync").getJSONObject("reply"))
        assertEquals(old, again)
        openStore().applyExplicitCleanup(again.cutoff?.toEpochMilli(), again.deleted.toSet()) { it }
        val expect = case.getJSONObject("expect")
        assertEquals(afterFirst, openStore().clips().map { it.getString("conversation") })
        assertEquals(expect.getJSONArray("remainingRefs").strings(), openStore().clips().map { it.getString("conversation") })
        assertEquals(expect.getInt("phoneDays"), settings.retentionDays)
        assertEquals(canonicalJson(wire.getJSONObject(expect.getString("lastAck")).getJSONObject("body")), canonicalJson(again.ack()))
        assertEquals(setOf(refs.getValue("fixture-ref-c")), openStore().clips().map { it.audioClipId() }.toSet())
    }

    @Test fun automaticExpiryOnlyComesFromLocalMaintenance() {
        val case = case("automatic-expiry")
        val initial = case.getJSONObject("initial")
        initialized = true
        val store = openStore(fresh = true)
        initial.getJSONArray("clipAgeDays").ints().forEach { store.clip(daysAgo(it)) }
        val cleanup = ExplicitCleanup.parse(wire.getJSONObject("noCleanup"))
        assertTrue(cleanup.isEmpty)
        store.applyExplicitCleanup(null, cleanup.deleted.toSet()) { it }
        val expect = case.getJSONObject("expect")
        fun ages() = openStore().clips().map { ((now - it.getLong("start")) / DAY).toInt() }
        assertEquals(expect.getJSONArray("afterSync").ints(), ages())
        openStore().prune(initial.getInt("phoneDays"))
        assertEquals(expect.getJSONArray("afterMaintenance").ints(), ages())
        assertEquals(expect.getInt("cleanupAcksWithDeletes"), cleanup.ack().getJSONArray("deleted").length())
    }

    @Test fun unreadableMetadataFollowsExplicitTimeCleanupOnly() {
        val case = case("unreadable-meta")
        val initial = case.getJSONObject("initial")
        initialized = true
        val store = openStore(fresh = true)
        store.clear()
        val files = initial.getJSONArray("files").objects().associate { file ->
            val id = "00000000-0000-0000-0000-00000000000" + (if (file.getString("id") == "bad-old") "1" else "2")
            val meta = File(dir, "$id$META").apply { writeBytes(byteArrayOf(2)); assertTrue(setLastModified(Instant.parse(file.getString("mtime")).toEpochMilli())) }
            File(dir, "$id.pcm.enc").writeBytes(byteArrayOf(2))
            file.getString("id") to meta
        }
        fun remaining() = files.filterValues { it.exists() }.keys.toList()
        val events = case.getJSONArray("events").strings()
        assertEquals("delete by unknown ref", events[0])
        openStore().applyExplicitCleanup(null, setOf("fixture-unknown-ref")) { it }
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getJSONArray("afterRef").strings(), remaining())
        val before = Instant.parse(events[1].substringAfterLast(' ')).toEpochMilli()
        openStore().applyExplicitCleanup(before, emptySet()) { it }
        openStore().applyExplicitCleanup(before, emptySet()) { it }
        assertEquals(expect.getJSONArray("remaining").strings(), remaining())
    }

    @Test fun disconnectOrRemovalLeavesThePhonesAudioAlone() {
        val case = case("disconnect-or-removed")
        val initial = case.getJSONObject("initial")
        initialized = false
        val first = openStore(fresh = true)
        initial.getJSONArray("clips").strings().forEach { first.clip(daysAgo(1), conversation = it) }
        val settings = Settings(initial.getInt("phoneDays"))
        assertTrue(migrate(openStore(), settings, LegacyAudioCache(null, named(initial.getString("localVoice")), paired = true)))
        initialized = true
        // Leaving and an authenticated removal pass the same barrier; a late reply from the old hub has no seed path.
        assertFalse(migrate(openStore(), settings, LegacyAudioCache(1, seedA, paired = false)))
        assertFalse(openStore().acceptInitialVoiceprint(seedA))
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getInt("phoneDays"), settings.retentionDays)
        assertVoice(named(expect.getString("localVoice")), openStore())
        assertEquals(expect.getJSONArray("clips").strings(), openStore().clips().map { it.getString("conversation") })
    }

    @Test fun newPhoneSendsTheLocalRequestAndOnlyAppliesExplicitCleanupFromEitherHub() {
        for (row in fixture.getJSONArray("compatibility").objects().filter { it.getString("phone") == "new" }) {
            val request = wire.getJSONObject(row.getString("request"))
            assertEquals(request.getJSONObject("body").toString(), ExplicitCleanup.request().toString())
            val reply = ExplicitCleanup.parse(wire.getJSONObject(row.getString("reply")).getJSONObject("reply"))
            assertEquals("explicitOnly", row.getString("apply"))
            assertEquals(ExplicitCleanup.parse(wire.getJSONObject("newSync").getJSONObject("reply")), reply)
            assertFalse(row.getBoolean("consumeSyncVoice"))
        }
    }

    @Test fun barrierRetriesAfterAFailureAndRunsOnceForConcurrentCallers() {
        val lock = Any()
        val runs = AtomicInteger()
        var fail = true
        val barrier = LocalAudioBarrier(lock) {
            runs.incrementAndGet()
            if (fail) error("synthetic storage failure")
            Thread.sleep(20)
        }
        assertThrows(IllegalStateException::class.java) { barrier.require() }
        assertFalse("A failed upgrade is not success", barrier.done)
        fail = false
        val pool = Executors.newFixedThreadPool(6)
        val start = CountDownLatch(1)
        val done = (1..6).map { pool.submit { start.await(); barrier.require() } }
        start.countDown()
        done.forEach { it.get(5, TimeUnit.SECONDS) }
        pool.shutdown()
        assertTrue(barrier.done)
        assertEquals(2, runs.get())
    }

    @Test fun voicesAreNeverDroppedBeforeTheUpgradeFinished() {
        initialized = false
        val store = openStore(fresh = true)
        store.voice("not-heard-not-me", far, notMe = false)
        store.voice("rejected", seedB, notMe = true)
        store.saveLocalVoice(seedA, settled = true)
        // Loading and pruning before the barrier keeps every voice.
        openStore().prune(0)
        assertEquals(2, openStore().speakers().size)
        initialized = true
        openStore().prune(0)
        assertEquals(listOf("rejected"), openStore().speakers().map { it.getString("id") })
    }

    private fun JSONArray.strings() = List(length()) { getString(it) }
    private fun JSONArray.ints() = List(length()) { getInt(it) }

    private companion object { const val DAY = 86_400_000L }
}
