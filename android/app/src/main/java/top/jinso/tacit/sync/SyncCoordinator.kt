package top.jinso.tacit.sync

import top.jinso.tacit.data.ComputerBackup
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.data.driveTarget
import top.jinso.tacit.data.sharedGrant
import top.jinso.tacit.data.SharedGrant
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.R
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.bouncycastle.crypto.AsymmetricCipherKeyPair
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.ask.AskReply
import top.jinso.tacit.ask.AskTurn
import top.jinso.tacit.ask.askComputer
import top.jinso.tacit.ask.askViewer
import top.jinso.tacit.audio.SegmentRecordings
import top.jinso.tacit.audio.AudioPoll
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.PENDING_AUDIO_SEED
import top.jinso.tacit.audio.PHONE_RELISTEN_ENABLED
import top.jinso.tacit.backup.DriveBackupWorker
import top.jinso.tacit.backup.DriveFailure
import top.jinso.tacit.backup.DriveState
import top.jinso.tacit.backup.DriveTransfer
import top.jinso.tacit.data.Keys
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.SyncObservation
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.summary.SummaryWorker
import top.jinso.tacit.wechat.WeChatChatMatch
import top.jinso.tacit.wechat.WeChatMessage
import java.io.IOException
import java.time.ZoneId
import java.util.concurrent.ConcurrentHashMap

private const val ASK_CALL_WAIT_MS = 230_000L

internal data class MacStatus(
    val name: String?, val manual: String, val removed: Boolean, val lastSync: Long,
    val pending: Int, val rejected: Map<String, Int>, val error: SyncError?,
    val relayDisabled: Boolean = false, val relayConfigured: Boolean = false,
    val computerBackup: ComputerBackup? = null, val driveTarget: DriveTarget? = null,
)

internal data class SettingsCopyPeer(val destination: SyncDestination, val syncError: String?)

internal class SyncCoordinator(
    private val app: TacitApp,
    private val openVault: () -> Vault = { app.vault },
    timelineDisk: TimelineDisk = EncryptedTimelineDisk(app),
    private val syncObservations: SyncObservations = SyncObservations { result, destination ->
        app.recentOperations.record(result, destination)
    },
    originalDisk: TimelineOriginalDisk = EncryptedTimelineOriginalDisk(app),
) {
    private val mutex = Mutex()
    private var recordingScan = RecordingReadAhead()
    private data class PendingPair(val invite: Invitation, val keys: AsymmetricCipherKeyPair, val relay: RelayPairRequest)
    private var pendingPair: PendingPair? = null
    private val vault get() = openVault()
    private val timelineCache = TimelineCache(timelineDisk, deletedRecords = { vault.withdrawnTimelineIds(it) },
        originals = originalDisk)
    private val timeline = TimelineSync(timelineCache)
    private val relayBackoff = RelayRateLimit(SystemClock::elapsedRealtime)
    private val recentPublisher = RecentOperationPublisher()
    private val operationRelayBackoff = RelayRateLimit(SystemClock::elapsedRealtime)
    private val directDiscovery = DirectDiscoveryBackoff(SystemClock::elapsedRealtime)
    private val originalReads = Mutex()
    private val originalRequests = ConcurrentHashMap.newKeySet<String>()
    private var timelineWorkerScheduled = false
    // Outlives the page, so the computer hears about a disconnect even if you leave right away.
    private val farewells = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val originalPrefetchScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var originalPrefetch: Job? = null
    private var prefetchGeneration: OriginalPrefetchGeneration? = null
    val timelineSnapshots = timelineCache.snapshots
    val originalRevision = timelineCache.originalRevision
    val originalWithdrawal = timelineCache.originalWithdrawal
    val pendingHistory = timelineCache.pendingHistory
    val sharedOutcomes = MutableSharedFlow<WriteOutcome>(extraBufferCapacity = 16)
    /** Keeps an incoming timeline update from changing ownership during a local activity write. */
    internal inline fun <T> withTimelineSnapshot(block: (TimelineSnapshot) -> T): T =
        synchronized(timelineCache) { block(timelineSnapshots.value) }
    val catchUp = TimelineCatchUpRequests()

    /** How long the foreground page waits before refreshing again: shorter while a catch-up it asked for is running. */
    fun timelineRefreshDelay(): Long = catchUp.refreshDelay(timelineSnapshots.value)

    suspend fun timelineCacheUsage() = withContext(Dispatchers.IO) { timelineCache.usage() }

    /** Each database transaction is independent. Release the cache monitor between batches
     * so foreground search, deletion and sync can continue without waiting for the full scan. */
    suspend fun compactTimelineCache(active: () -> Boolean): Boolean {
        val data = vault.syncConnection()?.takeUnless { it.optBoolean("removed") } ?: return true
        val owner = timelineOwner(data)
        var first = true
        while (active()) {
            if (timelineCache.compactNext(owner, first)) return true
            first = false
            kotlinx.coroutines.delay(15)
        }
        return false
    }

    suspend fun discardTimelineCache() = withContext(Dispatchers.IO) {
        mutex.withLock {
            val connection = vault.syncConnection()
            if (connection != null && RelayTimeline.invalidateAfterDiscard(connection)) {
                vault.saveSyncConnection(connection)
            }
            timeline.discard()
        }
    }

    suspend fun status(includeReasons: Boolean): MacStatus = withContext(Dispatchers.IO) {
        val data = vault.syncConnection()
        MacStatus(data?.optionalString("name"), data?.optString("manual").orEmpty(),
            data?.optBoolean("removed") == true, data?.optLong("lastSync") ?: 0L,
            if (data == null) 0 else vault.pendingCount(),
            if (data == null) emptyMap() else vault.rejectedReasons(includeReasons),
            data?.optionalString("error")?.let { stored ->
                restoreSyncError(stored, AppLocale.strings(app, AppLang.ZH))
            }, data?.optBoolean("relayDisabled") == true, data?.optJSONObject("relay") != null,
            ComputerBackup.read(data), data.driveTarget())
    }

    // Never enter the sync mutex, its discovery backoff, or a mailbox
    // fallback. Keep one paired client for the whole upload, including abort.
    suspend fun driveTransfer(expected: DriveTarget): DriveTransfer {
        val data = vault.syncConnection()?.takeIf { it.driveTarget() == expected }
            ?: throw DriveFailure(DriveState.RECONFIRM)
        val origin = MacDiscovery(app).find(expected.destination.hub, data.optionalString("last"),
            data.getJSONArray("addresses").strings(), data.optionalString("manual"), networkBudget(),
            cancellableProbes = true)
        return DriveTransfer(expected.slot, deviceClient(data, origin)::send)
    }

    suspend fun pair(uri: String, address: String, onRelayWaiting: suspend () -> Unit = {}): SyncDestination = withContext(Dispatchers.IO) {
        mutex.withLock {
            // The old computer cache must have become the phone's own settings before any pairing changes it.
            audio.consumePendingSeed()
            val previous = vault.syncConnection()
            check(previous?.optBoolean("removed") != false)
            val invite = Invitation.parse(uri)
            val manual = parseAddress(address)
            val last = previous?.takeIf { it.optString("hub") == invite.hubId }?.optionalString("last")
            val pending = pendingPair?.takeIf { it.invite == invite }
            val keys = pending?.keys ?: DeviceEnvelope.generate()
            val public = DeviceEnvelope.public(keys).base64url()
            val continuity = pairingContinuity(invite, public, vault.pairingKey(invite.hubId), ::restoreKeys)
            val secret = DeviceEnvelope.secret(keys)
            val wrapped = try { Keys(app).wrapDeviceKey(secret, public).base64url() } finally { secret.fill(0) }
            val customName = runCatching { Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull()
            val phoneName = pairingDeviceName(customName, Build.MODEL, Build.BRAND, AppLocale.strings(app))
            pairWithAvailableTransport(invite, keys, phoneName, findMac = {
                MacDiscovery(app).find(invite.hubId, last, invite.addresses, manual)
            }, rateLimit = relayBackoff, pendingRelay = pending?.relay, continuity = continuity.proof, relayRequest = {
                RelayPairRequest(invite, keys, phoneName, continuity.proof).also { pendingPair = PendingPair(invite, keys, it) }
            }, onRelayWaiting = onRelayWaiting) { paired, origin ->
                vault.pairSyncConnection(JSONObject().put("device", paired.id).put("hub", invite.hubId)
                    .put("name", invite.macName).put("hubKey", invite.publicKey).put("private", wrapped)
                    .put("public", public)
                    .put("addresses", JSONArray(invite.addresses)).put("last", origin).put("manual", manual)
                    .put("relay", paired.relay?.json()).put("role", paired.role)
                    // Kept with this pairing until the phone has used it, so a crash cannot lose or repeat it.
                    .put(PENDING_AUDIO_SEED, pendingSeed(paired.initialVoiceprint)), replaceContinuityKey = continuity.replaceStoredKey)
                // A failure here leaves the receipt for offline startup or the next pairing action or sync.
                runCatching { audio.consumePendingSeed() }
                app.captureState.sample()
                pendingPair = null
                app.prefs.hubLanguage = null
                SyncWorker.schedulePeriodic(app)
                timelineWorkerScheduled = true
                SyncWorker.enqueue(app)
            }
            requireNotNull(vault.syncConnection().liveDestination())
        }
    }

    fun settingsCopyPeers() = vault.syncChanges.map {
        withContext(Dispatchers.IO) {
            val data = vault.syncConnection()
            data.settingsCopyDestination()?.let { SettingsCopyPeer(it, data?.optString("error")) }
        }
    }.distinctUntilChanged()

    suspend fun copyableSettings(expected: SyncDestination): PhoneSettingsCopy? = withContext(Dispatchers.IO) {
        originalReads.withLock {
            val data = vault.syncConnection() ?: return@withLock null
            if (data.settingsCopyDestination() != expected) return@withLock null
            val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
            val offer = readPhoneSettingsCopy(expected) { op, body ->
                withTimelineTransport(data, config) { send -> send(op, body) }
            }
            offer?.takeIf { vault.syncConnection().settingsCopyDestination() == expected }
        }
    }

    suspend fun applyCopiedSettings(offer: PhoneSettingsCopy, section: CopySetting? = null): Boolean = withContext(Dispatchers.IO) {
        mutex.withLock {
            if (vault.syncConnection().settingsCopyDestination() != offer.destination) return@withLock false
            offer.write(section) { summary, transcription ->
                vault.saveCopiedModelSettings(summary, transcription)
                if (summary != null) SummaryWorker.apply(app, true)
            }
        }
    }

    suspend fun updateManual(address: String) = withContext(Dispatchers.IO) {
        mutex.withLock {
            val data = vault.syncConnection() ?: return@withLock
            val manual = parseAddress(address)
            if (manual != data.optionalString("manual")) originalPrefetch?.cancel()
            data.put("manual", manual).allowImmediateRetry()
            vault.saveSyncConnection(data)
            SyncWorker.enqueue(app)
        }
    }

    /**
     * The phone forgets the connection first. Telling the computer is best effort: it can still remove the phone itself.
     * Only what came from the computer goes; recordings, voices, retention, text and the phone's summaries stay.
     * Deletions the computer has not heard of come first. If they cannot be handed over the phone stays connected and
     * this returns false; with [leaveDeletes] it disconnects anyway and those records stay on the computer.
     */
    suspend fun disconnect(leaveDeletes: Boolean = false): Boolean = withContext(Dispatchers.IO) {
        mutex.withLock {
            // Keep the connection if its old audio settings or first pairing receipt still need to be saved.
            audio.consumePendingSeed()
            val previous = vault.syncConnection()?.takeUnless { it.optBoolean("removed") }
            val told = if (previous == null || leaveDeletes) true else try {
                val destination = requireNotNull(previous.liveDestination())
                val journal = RelayJournal(previous, { vault.saveSyncConnection(previous) })
                if (journal.active?.sync == true && !journal.disabled) {
                    val keys = restoreKeys(previous)
                    val protocol = DeviceMessages(previous.getString("hubKey"), keys, destination.device)
                    val publisher = textSyncPublisher(previous, destination, keys, protocol, journal)
                    if (publisher?.run(offline = false, captureUnlocked = { false }, disconnect = true) == false) {
                        throw RelayWaiting()
                    }
                }
                handOverDeletes(previous)
            } catch (error: CancellationException) {
                throw error
            } catch (_: DeviceRemoved) {
                true // The computer already dropped this phone and takes nothing more from it.
            } catch (_: Exception) {
                return@withContext false
            }
            timeline.clear()
            vault.saveSyncConnection(null)
            app.prefs.hubLanguage = null
            SyncWorker.cancel(app)
            timelineWorkerScheduled = false
            if (previous != null) farewells.launch { leave(previous, mailboxOnly = !told) }
            true
        }
    }

    /**
     * Disconnecting drops the queue, so every waiting deletion goes first, even one an earlier round left in a mailbox.
     * True when the computer answered or nothing was waiting, false when its mailbox holds them.
     */
    private suspend fun handOverDeletes(data: JSONObject): Boolean {
        val destination = requireNotNull(data.liveDestination())
        fun sharedDeletes() = vault.pendingSharedWrites(limit = Int.MAX_VALUE).any { it.isDeletion }
        if (vault.pendingDeletes(destination).isEmpty() && !sharedDeletes()) return true
        val origin = try { findOrigin(data, networkBudget(), forceProbe = true) } catch (_: MacUnavailable) { null }
        val send: TimelineRequest
        if (origin != null) {
            val client = deviceClient(data, origin, networkBudget())
            handOver({ vault.pendingDeletes(destination, it) }) { ids ->
                confirmDeletes(destination, ids, client.send("delete", deleteBody(ids)))
            }
            send = client::send
        } else {
            val journal = RelayJournal(data, {})
            val mailbox = RelayMailbox(journal.active?.takeUnless { journal.disabled } ?: throw RelayWaiting(), rateLimit = relayBackoff)
            val protocol = DeviceMessages(data.getString("hubKey"), restoreKeys(data), destination.device)
            handOver({ vault.pendingDeletes(destination, it) }) { ids -> mailbox.put(protocol.handover("delete", deleteBody(ids))) }
            val relay = RelayExchange(protocol, journal, mailbox, { _, _ -> })
            send = { op, body -> relay.sendTransient(op, body, originalRequests) }
        }
        while (sharedDeletes()) if (!flushSharedWrites(data, send)) throw RelayWaiting()
        return origin != null
    }

    private suspend fun leave(data: JSONObject, mailboxOnly: Boolean) {
        val device = data.getString("device")
        val relay = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
        try {
            // Leaving removes the mailbox, so it must arrive behind the deletions waiting there.
            if (mailboxOnly) throw RelayWaiting()
            deviceClient(data, findOrigin(data, networkBudget(), forceProbe = true), networkBudget()).send("leave")
        } catch (_: Exception) {
            if (relay != null) try {
                RelayMailbox(relay, rateLimit = relayBackoff)
                    .put(DeviceMessages(data.getString("hubKey"), restoreKeys(data), device).handover("leave", JSONObject()))
            } catch (_: Exception) {
                // Offline. The computer keeps listing this phone until someone removes it there.
            }
        }
    }

    private fun segmentChannel(data: JSONObject, send: TimelineRequest): SegmentChannel {
        val destination = checkNotNull(data.liveDestination())
        val runtime = audio
        return SegmentChannel(destination, vault, runtime.segmentDelete,
            SegmentRecordings(runtime.store, vault, runtime.lock) { runtime.activeCaptureRun }, { ids ->
                // The sync mutex serializes projection writes. Invalidate late original reads even on an empty day.
                if (ids.isEmpty()) {
                    if (RelayTimeline.invalidateAfterDiscard(data)) vault.saveSyncConnection(data)
                } else RelayJournal(data, { vault.saveSyncConnection(data) }).withdrawSegmentVersions(ids)
                timeline.clear()
                timelineCache.clearForSegment()
            }, runtime::changed, send)
    }

    private fun segmentViewer(data: JSONObject) =
        (data.optJSONObject("relayTimeline")?.optionalString("role") ?: data.optString("role")) in setOf("view", "admin")

    private fun pendingCut(destination: SyncDestination): Boolean {
        val engine = audio.segmentDelete
        return RecorderCursors(destination, vault.segmentCursors(destination.hub), engine::pending, engine::status).hasPending()
    }

    private suspend fun pollSegments(data: JSONObject, send: TimelineRequest, recorderReady: Boolean = true) {
        // A local deletion can commit while a previous network request is in flight.
        val ready = recorderReady && audio.readyForAudioSync()
        try {
            segmentChannel(data, send).poll(segmentViewer(data), ready)
        } catch (error: DeviceStatus) {
            if (error.status !in setOf(400, 404) || audio.segmentDelete.pending()?.hub == data.getString("hub")) throw error
        }
    }

    private suspend fun registerSegments(data: JSONObject, send: TimelineRequest) {
        if (!audio.readyForAudioSync()) return
        try { segmentChannel(data, send).register() }
        catch (error: Exception) {
            if (error is CancellationException || error is DeviceRemoved) throw error
            // Registration is independent of the already accepted upload. The next round retries it.
        }
    }

    suspend fun <T> segmentRequest(expected: SyncDestination, action: suspend (SegmentChannel, TimelineRequest) -> T): T =
        withContext(Dispatchers.IO) {
            mutex.withLock {
                val data = checkNotNull(vault.syncConnection())
                check(data.liveDestination() == expected)
                val journal = RelayJournal(data, {})
                withTimelineTransport(data, journal.active?.takeUnless { journal.disabled }) { send ->
                    audio.requireInitialized()
                    action(segmentChannel(data, send), send)
                }
            }
        }

    suspend fun run(retry: Boolean, periodic: Boolean = false, fromForeground: Boolean = false) {
        // Keep WorkManager alive for this transfer. Waiting inside the lock would block edits,
        // disconnects and the transfer's own access-revoked handler.
        runRound(retry, periodic, fromForeground)?.join()
    }

    private suspend fun runRound(retry: Boolean, periodic: Boolean, fromForeground: Boolean): Job? = mutex.withLock {
        val data = try {
            vault.syncConnection()
        } catch (error: Exception) {
            if (error is CancellationException || !fromForeground) throw error
            timeline.clear()
            return@withLock null
        }
        if (data == null || data.optBoolean("removed")) {
            if (fromForeground) timeline.clear()
            return@withLock null
        }
        // A different trigger may have finished this round while its WorkManager timer was queued.
        if (retry && !data.has("retryAt")) return@withLock null
        if (data.has(PENDING_AUDIO_SEED)) runCatching { audio.consumePendingSeed() }
        if (periodic) app.captureState.sample()
        if (fromForeground && !timelineWorkerScheduled) {
            SyncWorker.schedulePeriodic(app)
            timelineWorkerScheduled = true
        }
        val wait = data.optLong("retryAt") - System.currentTimeMillis()
        val foregroundRecovery = wait > 0 && !periodic && fromForeground
        val repeatRound = fromForeground && !periodic && vault.pendingSharedWrites(limit = 1).isEmpty() &&
            foregroundRoundIsRepeat(data.optLong("lastSync"), System.currentTimeMillis(), wait)
        val hasTextRelay = data.optJSONObject("relay")?.opt("sync") == true && !data.optBoolean("relayDisabled")
        if (wait > 0 && !periodic && !fromForeground && !hasTextRelay) {
            if (retry) SyncWorker.retry(app, wait.coerceAtMost(MAX_RETRY))
            return@withLock null
        }
        val destination = requireNotNull(data.liveDestination())
        timelineCache.bind(timelineOwner(data))
        if (recordingScan.destination != destination) recordingScan = RecordingReadAhead(destination)
        val ctx = currentCoroutineContext()
        var recovered = false
        var transfer: Job? = null
        var publishAfterRound: (() -> Unit)? = null
        try {
            // New local edits can have appeared since the last pull. The mailbox sends before it reads.
            if (recordingScan.held.isNotEmpty()) recordingScan.held += vault.correctionsOf(recordingScan.held)
            recordingScan.held += vault.pendingAudioWithdrawals()
            val journal = RelayJournal(data, { vault.saveSyncConnection(data) })
            var unavailable: MacUnavailable? = null
            val origin = try { findOrigin(data, budget = if (fromForeground) networkBudget() else null, forceProbe = fromForeground) } catch (error: MacUnavailable) {
                unavailable = error
                null
            }
            if (origin == null) originalPrefetch?.cancel()
            // A foreground resume may refresh the local timeline during audio/relay backoff.
            if (fromForeground && origin == null && !repeatRound) timelineCache.refreshFailed()
            val device = destination.device
            val keys = restoreKeys(data)
            val hubKey = data.getString("hubKey")
            val protocol = DeviceMessages(hubKey, keys, device)
            val startingRelay = journal.active
            // Explicit withdrawals can still run if startup failed. Ordinary sync must see that
            // failure, and a missing boundary must not trigger a full erasure scan for every write.
            val storage by lazy { runCatching { audio.readyForAudioSync() } }
            runTextSync(data, destination, keys, protocol, journal, offline = origin == null) {
                storage.isSuccess && !pendingCut(destination)
            }
            if (repeatRound) {
                // A full round just finished; only the direct timeline is worth refreshing, no mailbox traffic.
                if (origin == null) return@withLock null
                val client = deviceClient(data, origin, networkBudget())
                pollSegments(data, client::send, storage.getOrThrow())
                return@withLock refreshDirectTimeline(client, refreshRelay(data, client, journal).role, data, origin)
            }
            fun exchange(mailbox: RelayMailbox) = RelayExchange(protocol, journal, mailbox,
                { delivery, reply -> applyRelayReceipt(data, delivery, reply) },
                canResubmit = { it.op != "ingest" || it.ids.all { id ->
                    id !in recordingScan.held && vault.canRetryUpload(destination, id) &&
                        (id in it.guarded || !vault.carriesSummaryExclusion(id))
                } },
                onResubmit = { delivery ->
                    if (delivery.op == "ingest") vault.withOperationJournal(destination) {
                        uploadResubmitted(delivery.ids.filter { id ->
                            vault.wire(id)?.let { JSONObject(it).optString("sensitivity") != "private" } == true
                        })
                    }
                },
                onResubmitFailure = { delivery, error ->
                    if (delivery.op == "ingest") uploadFailed(destination, delivery.ids, error)
                })
            // Keep ordinary sync's backoff independent of temporary text publication.
            if (wait > 0 && !periodic && !fromForeground) {
                if (retry) SyncWorker.retry(app, wait.coerceAtMost(MAX_RETRY))
                return@withLock null
            }
            val recorderReady = storage.getOrThrow()
            // A recorder cannot be committed until it has durably prepared. An idle collector can therefore
            // deposit new audio while the Mac sleeps. Viewers and pending recorders must check before replay.
            val checkedCuts = when {
                origin != null -> {
                    pollSegments(data, deviceClient(data, origin)::send, recorderReady)
                    true
                }
                startingRelay != null && !journal.disabled && wait <= 0 &&
                    (segmentViewer(data) || pendingCut(destination)) -> {
                    val relay = exchange(RelayMailbox(startingRelay, rateLimit = relayBackoff))
                    pollSegments(data, { op, body -> relay.sendTransient(op, body, originalRequests) }, recorderReady)
                    true
                }
                else -> false
            }
            if (!foregroundRecovery) {
                for (retired in journal.retired().filter { it != startingRelay }) {
                    drainRetired(data, journal, retired, protocol)
                }
            }
            if (startingRelay != null && !journal.disabled &&
                (origin == null || !foregroundRecovery && journal.deliveries().any { it.box == startingRelay.down && it.ids.isNotEmpty() })) {
                ctx.ensureActive()
                if (origin == null) {
                    pollRelayTimeline(data, journal, startingRelay, protocol, postDue = true,
                        budget = if (wait > 0) networkBudget() else null)
                } else {
                    try {
                        pollRelayTimeline(data, journal, startingRelay, protocol, postDue = false, budget = networkBudget())
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: DeviceRemoved) {
                        throw error
                    } catch (_: Exception) {
                        // A mailbox outage cannot block direct sync.
                    }
                }
            }
            journal.prune()

            if (origin != null) {
                val client = DeviceClient(hubKey, keys, { request ->
                    ctx.ensureActive()
                    deviceHttp(origin, request)
                }, device)
                journal.finishRound()
                val wasViewer = segmentViewer(data)
                val (role, backupStatus) = refreshRelay(data, client, journal)
                if (!wasViewer && role == "view") pollSegments(data, client::send, recorderReady)
                if (foregroundRecovery) {
                    directSyncRecovered(data, origin, vault::saveSyncConnection)
                    recovered = true
                }
                val changedShared = flushSharedWrites(data, client::send)
                if ((periodic || fromForeground || changedShared) && role == "view") {
                    transfer = refreshDirectTimeline(deviceClient(data, origin, networkBudget()), role, data, origin)
                }
                if (wait > 0 && !recovered) {
                    syncObservations.result(destination, SyncObservation.SKIPPED)
                    return@withLock transfer
                }
                publishAfterRound = { publishOperations(data, destination, protocol, origin, null) }
                data.put("last", origin)
                // Keep this on the direct route; delayed mailbox receipts
                // must never refresh the last observed backup status.
                val phoneReport = if (backupStatus) phoneBackupReport(vault::backupProfile) else null
                val capabilities = pullFromMac(recorderReady, destination, { op, body ->
                    if (op == "sync" && phoneReport != null) body.put("phone_backup", phoneReport)
                    client.send(op, body).also { reply ->
                        if (op == "sync" && backupStatus) {
                            ComputerBackup.observe(data, reply.optJSONObject("library_backup"), System.currentTimeMillis())
                        }
                    }
                })
                sendDirect(destination, client, journal)
                if (recorderReady) registerSegments(data, client::send)
                if (capabilities.aliases) sendParticipantAliases(destination, client::send)
                sendRelisten(destination, capabilities.relisten, client::send)
                syncSummaries(data, destination, System.currentTimeMillis(), client::send)
            } else {
                if (journal.disabled) timeline.clear()
                if (wait > 0) {
                    syncObservations.result(destination, SyncObservation.SKIPPED)
                    return@withLock transfer
                }
                val config = journal.active?.takeUnless { journal.disabled } ?: throw requireNotNull(unavailable)
                val mailbox = RelayMailbox(config, rateLimit = relayBackoff)
                val relay = exchange(mailbox)
                publishAfterRound = {
                    publishOperations(data, destination, protocol, null, journal.active?.takeUnless { journal.disabled })
                }
                journal.useMailbox(config) {
                    if (config != startingRelay) pollRelayTimeline(data, journal, config, protocol, postDue = true)
                    if (journal.active != config) throw RelayWaiting()
                    // Deposit queued writes before making a pull that needs the Mac to be awake.
                    relay.resumeWrites()
                    sendThroughRelay(destination, protocol, journal, mailbox, relay)
                    // Different cut pages and roles share the operation name. Never reuse the regular op-only journal.
                    val cutSend: TimelineRequest = { op, body -> relay.sendTransient(op, body, originalRequests) }
                    if (!checkedCuts || config != startingRelay) pollSegments(data, cutSend, recorderReady)
                    if (recorderReady) registerSegments(data, cutSend)
                    flushSharedWrites(data, cutSend)
                    val capabilities = pullFromMac(recorderReady, destination, relay::send, AudioPoll.CACHED)
                    if (capabilities.aliases) sendParticipantAliases(destination, relay::send, limit = 1)
                    sendRelisten(destination, capabilities.relisten, relay::send, limit = 1)
                    syncSummaries(data, destination, journal.roundTime(), relay::send, mailbox)
                    journal.finishRound()
                }
            }
            data.put("lastSync", System.currentTimeMillis())
            data.remove("retryAt")
            data.clearSyncFailure()
            vault.saveSyncConnection(data)
            syncObservations.result(destination, syncObservation(null))
            if (origin != null && data.driveTarget() != null) {
                runCatching { DriveBackupWorker.afterDirect(app, vault) }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: DeviceRemoved) {
            markRemoved(data)
        } catch (error: Exception) {
            if (!repeatRound) syncObservations.result(destination, syncObservation(error))
            if (error is RelayStatus && error.unauthorized && data.optBoolean("relayDisabled")) timeline.clear()
            if (foregroundRecovery && !recovered) {
                timelineCache.refreshFailed()
                return@withLock transfer
            }
            val failures = (data.optInt("failures") + 1).coerceAtMost(8)
            val delay = (30_000L shl (failures - 1)).coerceAtMost(MAX_RETRY)
            data.put("error", if (data.optBoolean("relayDisabled")) null else syncError(error).name).put("failures", failures).put("retryAt", System.currentTimeMillis() + delay)
            vault.saveSyncConnection(data)
            SyncWorker.retry(app, delay)
        }
        ctx.ensureActive()
        publishAfterRound?.invoke()
        transfer
    }

    suspend fun refreshTimeline(foreground: Boolean = false) = withContext(Dispatchers.IO) {
        if (foreground) {
            // Show the cached timeline at once, even offline; the network round waits for a connection.
            val data = try {
                vault.syncConnection()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                timeline.clear()
                return@withContext
            }
            if (data == null || data.optBoolean("removed")) {
                timeline.clear()
                return@withContext
            }
            timelineCache.bind(timelineOwner(data))
            // WorkManager runs the round so leaving the app does not cancel it midway. Its own lane keeps
            // the foreground flag from being swallowed by a queued network trigger; a round that follows a
            // just-finished one skips the mailbox (foregroundRoundIsRepeat).
            SyncWorker.enqueue(app, fromForeground = true)
            return@withContext
        }
        if (!mutex.tryLock()) return@withContext
        try {
            val data = try {
                vault.syncConnection()
            } catch (_: Exception) {
                // The app already shows the locked-vault state.
                timeline.clear()
                return@withContext
            }
            timelineCache.bind(data?.takeUnless { it.optBoolean("removed") }?.let(::timelineOwner))
            if (data == null || data.optBoolean("removed")) return@withContext
            try {
                val journal = RelayJournal(data, { vault.saveSyncConnection(data) })
                val config = journal.active?.takeUnless { journal.disabled }
                val origin = try { findOrigin(data, networkBudget()) } catch (_: MacUnavailable) { null }
                if (origin == null) originalPrefetch?.cancel()
                val budget = networkBudget()
                if (origin != null) {
                    val client = deviceClient(data, origin, budget)
                    pollSegments(data, client::send)
                    refreshDirectTimeline(client, refreshRelay(data, client, journal).role, data, origin)
                } else if (journal.disabled) {
                    timeline.clear()
                } else {
                    timelineCache.refreshFailed()
                    if (config != null) {
                        val protocol = DeviceMessages(data.getString("hubKey"), restoreKeys(data), data.getString("device"))
                        if (segmentViewer(data)) {
                            val relay = RelayExchange(protocol, journal,
                                RelayMailbox(config, remainingMillis = budget, rateLimit = relayBackoff), { _, _ -> })
                            pollSegments(data, { op, body -> relay.sendTransient(op, body, originalRequests) })
                        }
                        pollRelayTimeline(data, journal, config, protocol, postDue = true, budget = budget)
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: DeviceRemoved) {
                markRemoved(data)
            } catch (error: RelayStatus) {
                if (error.unauthorized) timeline.clear() else timelineCache.refreshFailed()
            } catch (_: Exception) {
                // Keep the last confirmed view while the hub is unreachable.
                timelineCache.refreshFailed()
            }
        } finally {
            mutex.unlock()
        }
    }

    private suspend fun refreshDirectTimeline(client: DeviceClient, role: String?, data: JSONObject, origin: String): Job? {
        val page = try {
            timeline.pull(role) { op, body ->
                client.send(op, body).also { reply ->
                    if (op == "projection.pull" && data.applySharedPage(reply)) persistSharedAccess(data)
                }
            } ?: run {
                if (data.remove("shared_revision") != null) persistSharedAccess(data)
                return null
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: DeviceRemoved) {
            throw error
        } catch (error: DeviceStatus) {
            if (error.status == 403 && data.remove("shared_revision") != null) persistSharedAccess(data)
            timelineCache.refreshFailed()
            return null
        } catch (_: Exception) {
            // A projection failure should not prevent audio sync.
            timelineCache.refreshFailed()
            return null
        }
        catchUpToday(client)
        if (page.opt("original_prefetch") != true) return null
        return startOriginalPrefetch(data, origin, page.optInt("shared_history") == 1)
    }

    private fun startOriginalPrefetch(connection: JSONObject, origin: String, sharedHistory: Boolean): Job? {
        val route = directRoute(connection)
        if (route.network == null) return null
        val snapshot = timelineCache.originalSnapshot(route.owner, TimelineOriginalAccess.DETAIL) ?: return null
        val generation = OriginalPrefetchGeneration(route, origin, snapshot, sharedHistory)
        if (originalPrefetch?.isActive == true && generation == prefetchGeneration) return originalPrefetch
        originalPrefetch?.cancel()
        prefetchGeneration = generation
        originalPrefetch = originalPrefetchScope.launch {
            try {
                prefetchDirectOriginals(connection, generation)
            } catch (error: CancellationException) {
                throw error
            } catch (_: DeviceRemoved) {
                updateAfterOriginalFailure(connection) { markRemoved(it) }
            } catch (error: DeviceStatus) {
                if (error.status == 403) revokeOriginalAccess(connection)
            } catch (_: Exception) {
                // Prefetch is best effort. Another direct pull can continue with the missing records.
            }
        }
        return originalPrefetch
    }

    private data class OriginalPrefetchGeneration(val route: DirectRoute, val origin: String, val snapshot: TimelineOriginalSnapshot, val sharedHistory: Boolean)

    private suspend fun prefetchDirectOriginals(connection: JSONObject, generation: OriginalPrefetchGeneration) = coroutineScope {
        val (route, origin, snapshot) = generation
        val job = checkNotNull(coroutineContext[Job])
        val withdrawal = launch {
            timelineSnapshots.first { it.invalidation != snapshot.invalidation }
            job.cancel()
        }
        val connectivity = app.getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { if (network.networkHandle != route.network) job.cancel() }
            override fun onLost(network: Network) { if (network.networkHandle == route.network) job.cancel() }
        }
        connectivity.registerDefaultNetworkCallback(callback)
        try {
            val client = deviceClient(connection, origin, budget = { 4_000 })
            val direct = client.timelineSender(cancellable = true)
            fun current() = job.isActive && vault.syncConnection()?.takeIf { it.askViewer() != null }
                ?.let(::directRoute) == route && timelineCache.originalSnapshot(route.owner, TimelineOriginalAccess.DETAIL) == snapshot
            prefetchTimelineOriginals(direct, originalReads, missing = {
                // Mixed segments also reference phone originals. The desktop cache never stores those.
                val missing = timelineCache.missingOriginals(snapshot)
                missing - vault.localAndroidRecordIds(missing)
            }, isCurrent = ::current, save = { ids, rows -> timelineCache.saveOriginals(snapshot, ids, rows, prefetched = true) })
            if (generation.sharedHistory) {
                val grant = connection.sharedGrant()
                backfillSharedText(timelineCache, snapshot, direct, originalReads, connection.getString("device"), ::current,
                    onUnavailable = { removed -> withdrawSharedWrites(grant, removed) })
            }
        } finally {
            withdrawal.cancel()
            connectivity.unregisterNetworkCallback(callback)
        }
    }

    /** Asks the computer to catch up today while it is on screen. A failure only leaves the drafts to its regular round. */
    private fun catchUpToday(client: DeviceClient) {
        val request = catchUp.due(timelineSnapshots.value) ?: return
        try {
            catchUp.accepted(request, client.send("timeline.catch-up", request), timelineSnapshots.value)
        } catch (error: CancellationException) {
            throw error
        } catch (error: DeviceRemoved) {
            throw error
        } catch (_: Exception) {
            // An older computer does not know this request.
        }
    }

    suspend fun queueSharedWrite(write: SharedWrite, replaces: String? = null): Boolean = withContext(Dispatchers.IO) {
        if (!vault.queueSharedWrite(write, replaces)) return@withContext false
        SyncWorker.enqueue(app, fromForeground = true, sharedWrite = true)
        true
    }

    private fun withdrawSharedWrites(grant: SharedGrant?, removed: Set<String>) {
        if (grant != null && vault.withdrawSharedWrites(grant, removed)) sharedOutcomes.tryEmit(WriteOutcome.GONE)
    }

    suspend fun cancelConflict(write: SharedWrite) = withContext(Dispatchers.IO) { vault.finishSharedWrite(write) }

    suspend fun segmentVersions(grant: SharedGrant, roots: Set<String>): Map<String, String> = withContext(Dispatchers.IO) {
        val data = vault.syncConnection()?.takeIf { it.sharedGrant() == grant } ?: throw DeviceRemoved()
        val cached = timelineCache.sharedVersions(timelineOwner(data), roots) + vault.askRevisions(roots)
        val missing = roots - cached.keys
        val versions = if (missing.isEmpty()) cached else cached + timelineOriginals(
            missing, TimelineOriginalAccess.DETAIL, expectedViewer = grant.destination
        ).mapNotNull { record -> record.versionId?.let { record.id to it } }.toMap()
        if (versions.keys != roots || vault.syncConnection().sharedGrant() != grant) throw RelayWaiting()
        versions
    }

    suspend fun sharedMark(grant: SharedGrant, record: TimelineOriginal, start: Int, end: Int): Boolean =
        withContext(Dispatchers.IO) {
            val data = vault.syncConnection()?.takeIf { it.sharedGrant() == grant } ?: throw DeviceRemoved()
            val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
            val result = withTimelineTransport(data, config, networkBudget()) { send ->
                send("quote-marks.selection", JSONObject().put("record_id", record.id).put("version_id", record.versionId)
                    .put("start", start).put("end", end))
            }
            if (vault.syncConnection().sharedGrant() != grant) throw DeviceRemoved()
            result.getBoolean("marked")
        }

    private suspend fun flushSharedWrites(data: JSONObject, send: TimelineRequest): Boolean {
        val grant = data.sharedGrant() ?: return false
        var changed = false
        val removed = mutableSetOf<String>()
        for (write in vault.pendingSharedWrites()) {
            if (write.roots.any { it in removed }) continue
            val result = try {
                write.send(grant, send)
            } catch (error: CancellationException) {
                throw error
            } catch (error: DeviceRemoved) {
                throw error
            } catch (error: RelayStatus) {
                throw error
            } catch (_: IOException) {
                // A timeout after the hub committed must leave the exact mutation ready for another attempt.
                break
            }
            if (result == WriteOutcome.REVOKED) {
                data.remove("shared_revision")
                vault.saveSyncConnection(data)
                sharedOutcomes.tryEmit(result)
                break
            }
            changed = true
            if ((write.isDeletion && result == WriteOutcome.ACCEPTED) ||
                (result == WriteOutcome.GONE && write.segment == null)) {
                removed += write.roots
                timelineCache.withdrawRecords(write.roots)
                vault.withdrawSharedWrites(grant, write.roots)
            } else {
                val keepDraft = (result == WriteOutcome.CONFLICT || result == WriteOutcome.REJECTED) && write.text != null
                vault.finishSharedWrite(write, blocked = keepDraft)
                if (keepDraft) continue
            }
            sharedOutcomes.tryEmit(result)
        }
        return changed
    }

    suspend fun <T : Any> searchTimelineOriginals(
        viewer: SyncDestination, phrase: String, exclude: Set<String>, more: suspend (Map<String, T>) -> Boolean,
        match: (TimelineOriginal) -> T?,
    ): Map<String, T> = withContext(Dispatchers.IO) {
        val data = vault.syncConnection()?.takeIf { it.askViewer() == viewer } ?: return@withContext emptyMap()
        val results = timelineCache.searchOriginals(timelineOwner(data), phrase, exclude, {
            vault.syncConnection().askViewer() == viewer && more(it)
        }, match)
        if (vault.syncConnection().askViewer() == viewer) results else emptyMap()
    }

    suspend fun cachedTimelineOriginals(
        ids: Set<String>, access: TimelineOriginalAccess, expectedViewer: SyncDestination? = null,
    ): List<TimelineOriginal> = withContext(Dispatchers.IO) {
        val data = vault.syncConnection()?.takeUnless { it.optBoolean("removed") } ?: return@withContext emptyList()
        if (expectedViewer != null && data.askViewer() != expectedViewer) return@withContext emptyList()
        val records = timelineCache.readOriginals(timelineOwner(data), ids, access)
        if (expectedViewer == null || vault.syncConnection().askViewer() == expectedViewer) records else emptyList()
    }

    suspend fun timelineOriginals(
        ids: Set<String>, access: TimelineOriginalAccess, pinnedVersion: String? = null, expectedViewer: SyncDestination? = null,
    ): List<TimelineOriginal> = withContext(Dispatchers.IO) {
        originalReads.withLock {
            val data = vault.syncConnection()?.takeUnless { it.optBoolean("removed") } ?: throw DeviceRemoved()
            if (expectedViewer != null && data.askViewer() != expectedViewer) throw DeviceRemoved()
            val lastInvalidation = timelineSnapshots.value.invalidation
            val snapshot = timelineCache.originalSnapshot(timelineOwner(data), access, pinnedVersion)
            val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
            try {
                val originals = withTimelineTransport(data, config) { send -> readTimelineOriginals(ids, pinnedVersion, localDevice = data.getString("device"), send = send) }
                val current = vault.syncConnection()
                if (current == null || current.optBoolean("removed") || timelineOwner(current) != timelineOwner(data) ||
                    timelineSnapshots.value.invalidation != lastInvalidation ||
                    (expectedViewer != null && current.askViewer() != expectedViewer)) throw RelayWaiting()
                if (snapshot != null) timelineCache.saveOriginals(snapshot, ids, originals)
                if (pinnedVersion == null && access == TimelineOriginalAccess.DETAIL) {
                    withdrawSharedWrites(data.sharedGrant(), ids - originals.map { it.id }.toSet())
                }
                originals
            } catch (error: DeviceRemoved) {
                updateAfterOriginalFailure(data) { markRemoved(it) }
                throw error
            } catch (error: DeviceStatus) {
                if (error.status == 403) revokeOriginalAccess(data)
                throw error
            } catch (error: RelayStatus) {
                if (error.unauthorized) updateAfterOriginalFailure(data) {
                    val journal = RelayJournal(it, { vault.saveSyncConnection(it) })
                    if (config != null && journal.active == config) {
                        journal.disable(config)
                        timeline.clear()
                    }
                }
                throw error
            }
        }
    }

    suspend fun organizeTimelineNow(): JSONObject = withContext(Dispatchers.IO) {
        originalReads.withLock {
            val data = vault.syncConnection()
            val destination = data.liveDestination() ?: throw OrganizeTimelineUnavailable()
            checkNotNull(data)
            val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
            try {
                val reply = withTimelineTransport(data, config) { send -> send(ORGANIZE_TIMELINE_OP, JSONObject()) }
                if (vault.syncConnection().liveDestination() != destination) throw OrganizeTimelineUnavailable()
                reply
            } catch (_: DeviceRemoved) {
                updateAfterOriginalFailure(data) { markRemoved(it) }
                throw OrganizeTimelineUnavailable()
            } catch (error: DeviceStatus) {
                if (error.status in setOf(400, 403, 404)) throw OrganizeTimelineUnavailable()
                throw error
            }
        }
    }

    /**
     * Follows an "organize now" request until the computer finishes it. Null when this computer cannot report it
     * (an older hub answers 400), so the caller falls back to waiting for the drafts to change.
     */
    suspend fun organizeTimelineStatus(request: String): JSONObject? = withContext(Dispatchers.IO) {
        originalReads.withLock {
            val data = vault.syncConnection()
            data.liveDestination() ?: return@withLock null
            checkNotNull(data)
            val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
            try {
                withTimelineTransport(data, config) { send -> send(ORGANIZE_STATUS_OP, JSONObject().put("request", request)) }
            } catch (error: DeviceStatus) {
                if (error.status in setOf(400, 403, 404)) null else throw error
            }
        }
    }

    /** Best effort: the share screen only uses the answer to fill in a chat name it would otherwise ask for. */
    suspend fun matchWeChatChat(messages: List<WeChatMessage>, destination: SyncDestination): WeChatChatMatch? = withContext(Dispatchers.IO) {
        matchForwardedWeChat(originalReads, vault::syncConnection, messages, destination) { data, request, remainingMillis ->
            val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
            withTimelineTransport(data, config, remainingMillis) { send -> send(WECHAT_CHAT_MATCH_OP, request) }
        }
    }

    /** A failed route probe can fall back to the phone. Once sent, an interrupted remote Ask might still finish. */
    suspend fun askComputerIfReachable(
        viewer: SyncDestination, question: String, history: List<AskTurn>, language: AppLang, zone: ZoneId,
    ): AskReply? = withContext(Dispatchers.IO) {
        val data = vault.syncConnection()?.takeIf { it.askViewer() == viewer } ?: return@withContext null
        val config = RelayJournal(data, {}).let { it.active?.takeUnless { _ -> it.disabled } }
        var dispatched = false
        try {
            val invalidation = timelineSnapshots.value.invalidation
            val until = SystemClock.elapsedRealtime() + ASK_CALL_WAIT_MS
            val remaining = { (until - SystemClock.elapsedRealtime()).coerceAtLeast(0).toInt() }
            val reply = withTimeoutOrNull(ASK_CALL_WAIT_MS) {
                withTimelineTransport(data, config, remaining, probeAskRelay = true) { send ->
                    if (vault.syncConnection().askViewer() != viewer) return@withTimelineTransport null
                    dispatched = true
                    askComputer(question, history, language, zone, send)
                }
            }
            if (!dispatched) return@withContext null
            if (vault.syncConnection().askViewer() != viewer || timelineSnapshots.value.invalidation != invalidation) {
                throw RelayWaiting()
            }
            reply ?: throw RelayWaiting()
        } catch (error: DeviceRemoved) {
            updateAfterOriginalFailure(data) { markRemoved(it) }
            null
        } catch (error: DeviceStatus) {
            if (error.status == 403 || error.status == 404 || !dispatched) null else throw error
        } catch (error: IOException) {
            if (!dispatched) null else throw error
        }
    }

    private suspend fun <T> withTimelineTransport(
        data: JSONObject, config: RelayConfig?, remainingMillis: (() -> Int)? = null,
        probeAskRelay: Boolean = false, request: suspend (TimelineRequest) -> T,
    ): T {
        val discoveryBudget = if (probeAskRelay) networkBudget() else remainingMillis ?: networkBudget()
        val origin = withTimeoutOrNull(if (probeAskRelay) NETWORK_BUDGET else remainingMillis?.invoke()?.toLong() ?: NETWORK_BUDGET) {
            try { findOrigin(data, discoveryBudget, cancellableProbes = remainingMillis != null) }
            catch (error: MacUnavailable) { if (config == null) throw error else null }
        }
        if (remainingMillis != null) {
            currentCoroutineContext().ensureActive()
            if (remainingMillis() <= 0) throw RelayWaiting()
        }
        if (origin != null) {
            val client = if (remainingMillis == null) deviceClient(data, origin)
            else deviceClient(data) { payload -> deviceHttp(origin, payload, deadline = remainingMillis) }
            return request(client.timelineSender(cancellable = remainingMillis != null))
        }
        val journal = RelayJournal(data, {})
        val protocol = DeviceMessages(data.getString("hubKey"), restoreKeys(data), data.getString("device"))
        val mailbox = RelayMailbox(config ?: throw RelayWaiting(), remainingMillis, rateLimit = relayBackoff)
        val relay = RelayExchange(protocol, journal, mailbox, { _, _ -> })
        if (probeAskRelay) {
            // Mailbox reachability alone does not say whether the paired computer is awake.
            val probe = relay.sendTransient("relay", JSONObject(), originalRequests, cancellable = true)
            if (probe.optString("role") !in setOf("view", "admin")) throw DeviceStatus(403, "ask")
            return request { op, body ->
                relay.sendTransient(op, body, originalRequests, cancellable = true, replyWaitMillis = ASK_CALL_WAIT_MS)
            }
        }
        return request { op, body -> relay.sendTransient(op, body, originalRequests, cancellable = remainingMillis != null) }
    }

    private suspend fun revokeOriginalAccess(previous: JSONObject) {
        updateAfterOriginalFailure(previous) { latest ->
            // A delayed read must not revoke a newer grant from the same computer.
            if (latest.sharedGrant() != previous.sharedGrant()) return@updateAfterOriginalFailure
            timeline.clear()
            if (latest.remove("shared_revision") != null) persistSharedAccess(latest)
        }
    }

    private suspend fun updateAfterOriginalFailure(previous: JSONObject, update: (JSONObject) -> Unit) {
        // A detail read only takes the sync lock if it needs to update the paired connection.
        mutex.withLock {
            val latest = vault.syncConnection() ?: return@withLock
            if (timelineOwner(latest) == timelineOwner(previous)) update(latest)
        }
    }

    private fun timelineOwner(data: JSONObject) = data.getString("hub") + ":" + data.getString("device")

    fun withdrawTimelineRecords(ids: Set<String>) = timelineCache.withdrawRecords(ids)

    /** Puts the saved timeline in memory, so a first screen shows it together with the phone's own rows. */
    internal fun loadSavedTimeline() {
        val data = vault.syncConnection()?.takeUnless { it.optBoolean("removed") } ?: return
        timelineCache.bind(timelineOwner(data))
    }

    private fun relayTimeline(data: JSONObject, config: RelayConfig) =
        RelayTimeline(data, config.down, timelineCache, timeline, { vault.saveSyncConnection(data) })

    private fun pollRelayTimeline(
        data: JSONObject, journal: RelayJournal, config: RelayConfig, protocol: DeviceMessages,
        postDue: Boolean, budget: (() -> Int)? = null,
    ) {
        val state = relayTimeline(data, config)
        val mailbox = RelayMailbox(config, remainingMillis = budget, rateLimit = relayBackoff)
        val relay = RelayExchange(protocol, journal, mailbox, { delivery, reply -> applyRelayReceipt(data, delivery, reply) })
        journal.useMailbox(config) {
            relay.drain(timelineRequestIds = state.replyIds, originalRequests = originalRequests,
                operationReplyIds = operationReplyIds(data, config),
                onTimelineReply = { nonce, message ->
                    if (journal.active == config) state.reply(nonce, message, protocol)
                }, projection = state::push)
            if (postDue && journal.active == config) {
                state.postDue(protocol, mailbox::put)
                if (state.isViewer) catchUp.due(timelineSnapshots.value)?.let { request ->
                    // Unanswered on purpose: the result arrives with the computer's next timeline push,
                    // and the next mailbox scan removes the reply.
                    try {
                        mailbox.put(protocol.request("timeline.catch-up", request))
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        // The mailbox reports its own failures on the next scan.
                    }
                }
            }
        }
    }

    private fun drainRetired(data: JSONObject, journal: RelayJournal, config: RelayConfig, protocol: DeviceMessages) {
        try {
            journal.useMailbox(config) {
                val relay = RelayExchange(protocol, journal, RelayMailbox(config, rateLimit = relayBackoff),
                    { delivery, reply -> applyRelayReceipt(data, delivery, reply) })
                relay.drain(allowMove = false, originalRequests = originalRequests,
                    operationReplyIds = operationReplyIds(data, config)) { message ->
                    val active = journal.active
                    if (active == null) timeline.push(message, view = false)
                    else relayTimeline(data, active).push(message)
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // Retired mail is best effort. Continue syncing over the active route.
        }
    }

    private fun deviceClient(data: JSONObject, origin: String, budget: (() -> Int)? = null) =
        deviceClient(data) { request ->
            if (budget == null) deviceHttp(origin, request)
            else {
                val timeout = budget()
                if (timeout <= 0) throw RelayWaiting()
                deviceHttp(origin, request, timeout)
            }
        }

    private fun deviceClient(data: JSONObject, post: (ByteArray) -> DeviceHttpReply) =
        DeviceClient(data.getString("hubKey"), restoreKeys(data), post, data.getString("device"))

    private fun operationReplyIds(data: JSONObject, config: RelayConfig): Set<String> {
        val destination = data.liveDestination() ?: return emptySet()
        val legacy = vault.withOperationJournal(destination) { mail?.takeIf { it.box == config.down }?.nonce }
        val recent = runCatching {
            vault.recentOperationOutbox(destination, System::currentTimeMillis).mail()
                ?.takeIf { it.box == config.down && it.expiresAt > System.currentTimeMillis() }?.nonce
        }.getOrNull()
        return setOfNotNull(legacy, recent)
    }

    private fun publishOperations(
        data: JSONObject, destination: SyncDestination, protocol: DeviceMessages, origin: String?, config: RelayConfig?,
    ) {
        try {
            val publisher = OperationPublisher({ observe ->
                vault.withOperationJournal(destination) { observe() } != null
            })
            val deadline = SystemClock.elapsedRealtime() + 2_500L
            val budget = { (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0).toInt() }
            if (origin != null) publisher.direct(deviceClient(data, origin, budget)::send)
            else if (config != null) {
                relayBackoff.beforeRequest(config.space)
                publisher.relay(protocol, RelayMailbox(config, remainingMillis = budget, rateLimit = operationRelayBackoff))
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // Operations use a separate network budget and never change the business delivery state.
        }
        try {
            if (!vault.isActive(destination)) return
            val recent = vault.recentOperationOutbox(destination, System::currentTimeMillis)
            val deadline = SystemClock.elapsedRealtime() + 2_500L
            val budget = { (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0).toInt() }
            if (origin != null) recentPublisher.direct(destination, recent, deviceClient(data, origin, budget)::send)
            else if (config != null) {
                relayBackoff.beforeRequest(config.space)
                recentPublisher.relay(destination, recent, protocol,
                    RelayMailbox(config, remainingMillis = budget, rateLimit = operationRelayBackoff))
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // Best effort. The active pairing can replay the remaining events on a later round.
        }
    }

    private fun textSyncPublisher(
        data: JSONObject, destination: SyncDestination, keys: AsymmetricCipherKeyPair,
        protocol: DeviceMessages, journal: RelayJournal,
    ): TextSyncPublisher? {
        val config = journal.active?.takeIf { it.sync && !journal.disabled } ?: return null
        return TextSyncPublisher(data, destination, vault.textSyncOutbox(destination), { vault.saveSyncConnection(data) }, keys, protocol,
            RelayMailbox(config, rateLimit = relayBackoff), journal, attachContexts = { batch, body ->
                attachUploadContexts(destination, batch, body)
            })
    }

    private fun runTextSync(
        data: JSONObject, destination: SyncDestination, keys: AsymmetricCipherKeyPair,
        protocol: DeviceMessages, journal: RelayJournal, offline: Boolean, captureUnlocked: () -> Boolean,
    ) {
        val publisher = textSyncPublisher(data, destination, keys, protocol, journal) ?: return
        val now = System.currentTimeMillis()
        // Let the ordinary cooldown expire without delaying a newly queued privacy withdrawal.
        val canWrite = data.optLong("textSyncRetryAt") <= now
        val finished = try {
            publisher.run(offline, writesDue = canWrite, captureUnlocked = captureUnlocked)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // Temporary-copy transport does not change the normal sync round or certify an upstream receipt.
            false
        }
        if (finished && canWrite) {
            if (data.remove("textSyncRetryAt") != null) vault.saveSyncConnection(data)
        } else if (!finished && canWrite) {
            val delay = 30_000L
            data.put("textSyncRetryAt", now + delay)
            vault.saveSyncConnection(data)
            SyncWorker.retryTextSync(app, delay)
        }
    }

    private fun applyRelayReceipt(data: JSONObject, delivery: RelayJournal.Delivery, reply: JSONObject) {
        val destination = data.liveDestination() ?: return
        if (!vault.isActive(destination)) return
        when (delivery.op) {
            "audio.sync" -> {
                val cleanup = ExplicitCleanup.parse(reply)
                audio.receiveExplicitCleanup(destination.hub, cleanup.cutoff?.toEpochMilli(), cleanup.physicalRefs,
                    poll = if (delivery.legacyAudioPoll) AudioPoll.LEGACY else AudioPoll.LIVE)
                return
            }
            "sync" -> {
                val changes = readChangePage(reply, delivery.cursor ?: 0L).changes
                prepareAudioDeletes(destination, changes.filterIsInstance<RecordChange.Delete>())
                return
            }
            "ingest" -> vault.applyUploadReceipt(destination, delivery.ids, reply, delivery.guarded)
            "delete" -> confirmDeletes(destination, delivery.ids, reply)
            "conversations" -> return vault.receiveSummaryKnownTerms(destination, reply.optJSONArray("known_terms"))
        }
        data.put("lastSync", System.currentTimeMillis())
    }

    private data class DirectRoute(val owner: String, val network: Long?, val addresses: String?, val manual: String?)

    private fun directRoute(data: JSONObject): DirectRoute {
        val connectivity = app.getSystemService(ConnectivityManager::class.java)
        val active = connectivity.activeNetwork
        return DirectRoute(timelineOwner(data), active?.networkHandle,
            connectivity.getLinkProperties(active)?.linkAddresses?.toString(), data.optionalString("manual"))
    }

    private suspend fun findOrigin(
        data: JSONObject, budget: (() -> Int)? = null, forceProbe: Boolean = false,
        cancellableProbes: Boolean = false,
    ): String {
        val route = directRoute(data)
        val canRelay = !data.isNull("relay") && !data.optBoolean("relayDisabled")
        return directDiscovery.find(route, canRelay, forceProbe) {
            MacDiscovery(app).find(data.getString("hub"), data.optionalString("last"),
                data.getJSONArray("addresses").strings(), route.manual, budget ?: { Int.MAX_VALUE }, cancellableProbes)
        }
    }

    private fun networkBudget(): () -> Int {
        val deadline = SystemClock.elapsedRealtime() + NETWORK_BUDGET
        return { (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0).toInt() }
    }

    private fun restoreKeys(data: JSONObject) = restoreKeys(data.getString("public"), data.getString("private"))

    private fun restoreKeys(public: String, wrapped: String): AsymmetricCipherKeyPair {
        val secret = Keys(app).unwrapDeviceKey(wrapped.decode64(), public)
        return try { DeviceEnvelope.restore(secret, public.decode64(32)) } finally { secret.fill(0) }
    }

    /** Withdraws only what came from the computer; the phone's own audio, voices and summaries are untouched. */
    private fun markRemoved(data: JSONObject) {
        data.liveDestination()?.let { syncObservations.result(it, SyncObservation.REVOKED) }
        timeline.clear()
        // Until the one-time upgrade has saved them, keep the old cached settings it reads.
        val upgraded = runCatching { audio.requireInitialized() }.isSuccess
        data.put("removed", true)
        for (key in listOf("private", "shared_revision", "computerBackup", "relay", "relayDisabled", "relayRetired", "relayJournal", "relayRoundAt", "relayTimeline", "textSyncSince", "textSyncSpace", "textSyncEpoch", "textSyncGeneration", "textSyncGrant", "textSyncRetryAt", "error")) {
            data.remove(key)
        }
        if (upgraded) data.remove("audio")
        vault.saveSyncConnection(data)
        app.prefs.hubLanguage = null
        SyncWorker.cancel(app)
    }

    private val audio get() = AudioRuntime.get(app)

    private fun persistSharedAccess(data: JSONObject) {
        if (vault.syncConnection().sharedGrant() != data.sharedGrant() &&
            (vault.pendingSharedWrites(limit = 1).isNotEmpty() || vault.pendingSharedWrites(blocked = true, limit = 1).isNotEmpty()))
            sharedOutcomes.tryEmit(WriteOutcome.REVOKED)
        vault.saveSyncConnection(data)
    }

    private data class DirectAccess(val role: String?, val backupStatus: Boolean)

    private fun refreshRelay(data: JSONObject, client: DeviceClient, journal: RelayJournal): DirectAccess {
        val reply = try { client.send("relay") } catch (error: DeviceStatus) {
            if (error.status in setOf(400, 404)) {
                timeline.role(null)
                if (RelayTimeline.directRole(data, JSONObject())) vault.saveSyncConnection(data)
                return DirectAccess(null, false) // Older Mac.
            }
            throw error
        }
        val role = reply.optionalString("role")
        if (RelayTimeline.directRole(data, reply)) persistSharedAccess(data)
        journal.config(if (reply.isNull("relay")) null else RelayConfig.parse(reply.getJSONObject("relay")))
        val active = journal.active
        if (active == null) timeline.role(role)
        else relayTimeline(data, active).role(role)
        return DirectAccess(role, ComputerBackup.supportedBy(reply))
    }

    private fun prepareAudioDeletes(destination: SyncDestination, deletes: List<RecordChange.Delete>): Set<String> {
        if (deletes.isEmpty()) return emptySet()
        val waiting = vault.prepareAudioDeletions(destination, deletes)
        if (waiting.isNotEmpty()) withdrawTimelineRecords(vault.timelineIdsForDeletion(waiting))
        return waiting
    }

    private data class AudioCapabilities(val aliases: Boolean, val relisten: Boolean)

    private suspend fun pullFromMac(recorderReady: Boolean, destination: SyncDestination, send: TimelineRequest,
        poll: AudioPoll = AudioPoll.LIVE): AudioCapabilities {
        val runtime = audio
        val audioReady = recorderReady && runtime.readyForAudioSync()
        var aliases = false
        var relisten = false
        pullRecordingChanges({ op, body -> send(op, body) }, onLanguage = { app.prefs.hubLanguage = it },
            onAliases = { aliases = it }, onRelisten = if (PHONE_RELISTEN_ENABLED) { supported -> relisten = supported } else null,
            defer = { vault.awaitingAudioCut(destination, it) },
            deferredAudio = { deletes ->
                val protected = prepareAudioDeletes(destination, deletes)
                if (audioReady) emptySet() else protected
            },
            readAhead = recordingScan, fenced = vault.pendingAudioCut()?.recordIds.orEmpty(),
            correctionsOf = vault::correctionsOf,
            withdraw = { withdrawTimelineRecords(vault.timelineIdsForDeletion(it)) },
            audio = if (!audioReady) null else RecordingPageAudio(runtime.lock, { page ->
                check(vault.isActive(destination))
                vault.audioDeletionsFor(page)
            }, vault.textSyncOutbox(destination)::withdraw, runtime::applyRecordDeletions)) { page ->
            check(vault.isActive(destination))
            vault.applyChanges(destination, page)
        }
        if (audioReady) syncExplicitCleanup(send, vault.pendingAudioCut(), vault::erasedAudioRef, receive = { requested, refs ->
            check(vault.isActive(destination))
            runtime.receiveExplicitCleanup(destination.hub, requested, refs, poll)
        }) { purge, refs ->
            check(vault.isActive(destination))
            runtime.applyExplicitCleanup(purge, refs)
        }
        return AudioCapabilities(aliases, relisten)
    }

    private suspend fun sendRelisten(destination: SyncDestination, supported: Boolean,
        send: suspend (String, JSONObject) -> JSONObject, limit: Int = 20,
    ) = pushConversationRelisten(PHONE_RELISTEN_ENABLED, supported,
        {
            val held = recordingScan.held
            vault.pendingPhoneRelisten(destination, limit + minOf(held.size, SYNC_PAGE_SIZE))
                .filterNot { it.first.root in held }.take(limit)
        }, send, { vault.finishPhoneRelistenDelivery(destination, it) })

    private suspend fun sendParticipantAliases(destination: SyncDestination, send: suspend (String, JSONObject) -> JSONObject, limit: Int = 20) {
        val held = recordingScan.held
        val pending = vault.pendingParticipantAliases(destination, if (held.isEmpty()) limit else SYNC_PAGE_SIZE)
        for (write in pending.asSequence().filterNot { it.recordId in held || it.revisionId in held }.take(limit)) {
            if (!vault.isActive(destination)) return
            val reply = send("conversation.alias.set", write.wire())
            vault.confirmParticipantAlias(destination, write, reply)
        }
    }

    private fun sendDirect(destination: SyncDestination, client: DeviceClient, journal: RelayJournal) {
        while (true) {
            val ids = vault.pendingDeletes(destination, journal.inFlight("delete") + journal.inFlight("ingest"))
            if (ids.isEmpty()) break
            confirmDeletes(destination, ids, client.send("delete", deleteBody(ids)))
        }
        val deferred = mutableSetOf<String>()
        val held = journal.directUploadHolds(vault::correctionsOf) + recordingScan.held
        while (true) {
            val batch = vault.uploadBatch(destination, held + deferred)
            if (batch.isEmpty()) break
            val ids = batch.map { it.first }
            val body = JSONObject().put("records", JSONArray(batch.map { it.second }))
            attachUploadContexts(destination,batch,body)
            try {
                deferred += vault.applyUploadReceipt(destination, ids, client.send("ingest", body), guardedUploadIds(batch))
            } catch (error: Exception) {
                uploadFailed(destination, ids, error)
                throw error
            }
        }
    }

    private suspend fun sendThroughRelay(
        destination: SyncDestination, protocol: DeviceMessages, journal: RelayJournal, mailbox: RelayMailbox, relay: RelayExchange,
    ) {
        while (true) {
            val ids = vault.pendingDeletes(destination, journal.inFlight("delete") + journal.inFlight("ingest"))
            if (ids.isEmpty()) break
            var count = ids.size
            while (true) {
                val request = protocol.request("delete", deleteBody(ids.take(count)))
                try {
                    relay.sendWrite("delete", request, ids.take(count))
                    break
                } catch (error: EnvelopeTooLarge) {
                    if (count == 1) throw error
                    count /= 2
                }
            }
        }
        val deferred = mutableSetOf<String>()
        var messageLimit: Int? = null
        while (true) {
            val batch = vault.uploadBatch(destination, journal.inFlight("ingest") + recordingScan.held + deferred)
            if (batch.isEmpty()) break
            val limit = messageLimit ?: mailbox.messageBytes.also { messageLimit = it }
            val upload = relayUpload(protocol, batch, limit) { selected, body -> attachUploadContexts(destination,selected,body) }
            if (upload == null) {
                // A record too large for this mailbox can still go directly to the Mac.
                deferred += batch.first().first
                continue
            }
            val ids = batch.take(upload.count).map { it.first }
            try {
                val guarded = guardedUploadIds(batch.take(upload.count))
                val reply = relay.sendWrite("ingest", upload.request, ids, guarded)
                if (!acceptsGuardedUpload(reply)) deferred += guarded
            } catch (error: Exception) {
                uploadFailed(destination, ids, error)
                if (error !is EnvelopeTooLarge) throw error
                // A self-hosted limit can change between hello and PUT.
                messageLimit = minOf(limit, upload.request.json.size - 1)
            }
        }
    }

    private fun attachUploadContexts(destination: SyncDestination, batch: List<Pair<String, JSONObject>>, body: JSONObject) {
        val contexts = vault.withOperationJournal(destination) { uploadAttempts(tracedUploadIds(batch)) }.orEmpty()
        attachRecordContexts(body,batch.map { it.first },contexts)
    }

    private fun tracedUploadIds(batch: List<Pair<String, JSONObject>>) =
        batch.filter { it.second.optString("sensitivity") != "private" }.map { it.first }

    private fun uploadFailed(destination: SyncDestination, ids: List<String>, error: Exception) {
        vault.withOperationJournal(destination) { uploadFailure(ids, operationFailure(error)) }
    }

    private fun deleteBody(ids: List<String>) = JSONObject().put("ids", JSONArray(ids))

    private fun confirmDeletes(destination: SyncDestination, ids: List<String>, reply: JSONObject) {
        checkDeleteReceipt(reply, ids.size)
        if (!vault.isActive(destination)) return
        withdrawTimelineRecords(ids.toSet())
        vault.confirmDeletes(destination, ids)
    }

    private suspend fun syncSummaries(
        connection: JSONObject, destination: SyncDestination, now: Long,
        send: suspend (String, JSONObject) -> JSONObject, mailbox: RelayMailbox? = null,
    ) {
        val pullBody = summaryPullBody(now - SUMMARY_WINDOW, now, vault.summaryKnownTermsHash(destination))
        syncSummaryOperations(connection, pullBody, send, mailbox != null,
            saveLimit = { vault.saveSyncConnection(connection) },
            // Summaries a computer wrote for this phone are not kept; only its limit and optional terms are.
            receiveSummaries = { reply -> vault.receiveSummaryKnownTerms(destination, reply.optJSONArray("known_terms")) },
            uploadSummaries = { limits, request ->
                vault.pushOwnSummaries(destination, connection, limits, mailbox?.messageBytes ?: MAX_ENVELOPE, recordingScan.held, request)
            },
        )
    }

    private fun parseAddress(value: String): String? = value.trim().takeIf(String::isNotEmpty)?.let {
        try { macOrigin(it) } catch (_: Exception) { throw InvalidMacAddress() }
    }

    private companion object {
        const val MAX_RETRY = 3_600_000L
        // Enough for one full pass: known addresses in parallel (2 s), then Bonjour (5 s).
        const val NETWORK_BUDGET = 7_500L
        /** The share screen waits this long for a chat name before asking for one. */
        /** The Mac accepts at most 32 days per request. */
        const val SUMMARY_WINDOW = 31 * 86_400_000L
    }
}

internal class InvalidMacAddress : Exception()

/** Repeats until nothing is left to send; a queue that is not confirmed row by row reports what it already handed over. */
internal suspend fun handOver(pending: (Set<String>) -> List<String>, send: suspend (List<String>) -> Unit) {
    val handed = mutableSetOf<String>()
    while (true) {
        val ids = pending(handed)
        if (ids.isEmpty()) return
        send(ids)
        handed += ids
    }
}

/** What a new phone asks for: only the point limit and optional terms, never the computer's summaries. */
internal fun summaryPullBody(from: Long, to: Long, knownTermsHash: String?): JSONObject =
    JSONObject().put("from", from).put("to", to).put("device_local_summary", true).put("known_terms_hash", knownTermsHash)

/** The seed as kept with a pairing until used: present with null means "no seed", which also ends the chance. */
internal fun pendingSeed(seed: top.jinso.tacit.audio.Voiceprint?): JSONObject =
    JSONObject().put("voiceprint", seed?.let { JSONObject().put("vector", JSONArray(it.vector.map(Float::toDouble))).put("threshold", it.threshold) }
        ?: JSONObject.NULL)

/** An authenticated route shortens the wait. Only a completed sync retires the queued retry. */
private fun JSONObject.allowImmediateRetry() {
    if (has("retryAt")) put("retryAt", 0L)
}

private fun JSONObject.clearSyncFailure() {
    remove("error")
    remove("failures")
}

/** Remember the authenticated direct route before resuming uploads, which can fail independently. */
internal fun directSyncRecovered(data: JSONObject, origin: String, save: (JSONObject) -> Unit) {
    data.put("last", origin)
    data.allowImmediateRetry()
    data.clearSyncFailure()
    save(data)
}

internal enum class SyncError(val label: Int, val waiting: Boolean = false) {
    QUEUED(R.string.sync_queued, waiting = true),
    RELAY_RATE_LIMITED(R.string.sync_relay_rate_limited, waiting = true),
    RELAY_FULL(R.string.sync_relay_full, waiting = true),
    RELAY_WAITING(R.string.sync_relay_waiting, waiting = true),
    NETWORK_MISMATCH(R.string.sync_network_mismatch, waiting = true),
    MAC_UNAVAILABLE(R.string.sync_mac_unavailable, waiting = true),
    INVITE_EXPIRED(R.string.sync_invite_expired),
    INVITE_FOR_COMPUTER(R.string.sync_invite_for_computer),
    BATCH_TOO_LARGE(R.string.sync_batch_too_large),
    PAIR_RATE_LIMITED(R.string.sync_pair_rate_limited),
    PAIR_TIMED_OUT(R.string.sync_pair_timed_out),
    PAIR_RELAY_FULL(R.string.sync_pair_relay_full),
    INVALID_ADDRESS(R.string.sync_invalid_address),
    MAC_BUSY(R.string.sync_mac_busy),
    UPDATE_REQUIRED(R.string.sync_update_required),
    MAC_REJECTED(R.string.sync_mac_rejected),
    INVITE_INVALID(R.string.sync_invite_invalid),
    PAIR_FAILED(R.string.sync_pair_failed),
    RETRY(R.string.sync_retry),
}

internal fun restoreSyncError(stored: String, chinese: top.jinso.tacit.i18n.UiStrings): SyncError {
    SyncError.entries.firstOrNull { it.name == stored }?.let { return it }
    // Older versions saved the Chinese message, before the pairing UI supported any computer.
    val label = stored.replace(Regex(" ?Mac ?"), "电脑")
    return SyncError.entries.firstOrNull { chinese.text(it.label) == label } ?: SyncError.RETRY
}

internal fun syncError(error: Throwable, pairing: Boolean = false): SyncError = when {
    error is DeviceStatus && error.status == 426 -> SyncError.UPDATE_REQUIRED
    error is InviteExpired || (error is DeviceStatus && error.operation == "pair" && error.status == 403) ->
        SyncError.INVITE_EXPIRED
    error is InviteForComputer -> SyncError.INVITE_FOR_COMPUTER
    error is EnvelopeTooLarge -> SyncError.BATCH_TOO_LARGE
    // 配对是一次性动作，失败不会自动重试，不能说“会自动重试”。
    pairing && error is RelayPairTimedOut -> SyncError.PAIR_TIMED_OUT
    pairing && error is RelayStatus && error.status == 429 -> SyncError.PAIR_RATE_LIMITED
    pairing && error is RelayStatus && error.status == 507 -> SyncError.PAIR_RELAY_FULL
    error is RelayStatus && error.status == 429 -> SyncError.RELAY_RATE_LIMITED
    error is RelayStatus && error.status == 507 -> SyncError.RELAY_FULL
    error is RelayWaiting -> SyncError.RELAY_WAITING
    error is InvalidMacAddress -> SyncError.INVALID_ADDRESS
    pairing && error is MacUnavailable && error.networkMismatch -> SyncError.NETWORK_MISMATCH
    error is MacUnavailable || (error is IOException && error !is DeviceStatus) ->
        if (pairing) SyncError.MAC_UNAVAILABLE else SyncError.QUEUED
    error is DeviceStatus && error.status in setOf(500, 503) -> SyncError.MAC_BUSY
    error is DeviceStatus && error.status == 400 -> SyncError.MAC_REJECTED
    pairing && (error is IllegalArgumentException || error is java.net.URISyntaxException || error is org.json.JSONException) ->
        SyncError.INVITE_INVALID
    pairing -> SyncError.PAIR_FAILED
    else -> SyncError.RETRY
}
