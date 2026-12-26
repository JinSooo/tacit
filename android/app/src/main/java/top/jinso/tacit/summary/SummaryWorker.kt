package top.jinso.tacit.summary

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.core.ParticipantAlias
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit.MILLISECONDS
import java.util.concurrent.TimeUnit.MINUTES

/** Writes a summary for each finished conversation, like the Mac does, when the user turned on "AI 总结". */
internal class PhoneSummarizer(private val app: TacitApp) {
    private val vault get() = app.vault
    private val readings by lazy { MandarinReadings.load(app) }

    suspend fun run(resumeAt: Long = 0): Int = lock.withLock {
        val now = System.currentTimeMillis()
        val state = vault.summaryModel()?.takeIf { it.canStartSummary(now, resumeAt) } ?: return@withLock 0
        val model = state.summaryModelConfig()
        val lang = AppLocale.language(app)
        backoff.prepare(model, lang, now)
        val audio = AudioController(app)
        val pending = todo(now, audio, state.refusedSummaries())
        if (pending.isEmpty()) {
            // Keep the retryable error while there is work waiting for its next attempt.
            if (backoff.isEmpty()) vault.clearSummaryFailure(model, requireEnabled = true, onlyRetryable = true)
            return@withLock 0
        }
        val client = try {
            SummaryClient(model, lang)
        } catch (e: SummaryFailure) {
            fail(model, e)
            return@withLock 0
        }
        val evidence by lazy { audio.namedSpeakerEvidence().get() }
        fun localTerms(): List<String> =
            localSummaryKnownTerms(evidence, vault.localSummaryTermTimes(evidence.values.flatten().toSet()), now)
        val active = {
            vault.summaryModel()?.let { it.canStartSummary(System.currentTimeMillis()) && it.summaryModelConfig() == model } == true
        }
        writePhoneSummaries(pending, backoff, Pending::attempt, active = active, write = { (group, input, _, revisions, aliases), onRetryPause ->
            // A newly arrived record can change which records make up this conversation.
            fun sameGroup() = groups(now).firstOrNull { it.id == group.id }
                ?.let { it.recordIds == group.recordIds && !it.private } == true
            if (!synchronized(vault) { sameGroup() }) return@writePhoneSummaries false
            writeVersionedPhoneSummary(vault, group, input, revisions, client, active,
                currentRevisions = { vault.summaryInputRevisions(group.recordIds)?.takeIf { vault.summaryAliasRevisions(group.recordIds) == aliases } },
                currentTerms = vault::currentSummaryTerms, localTerms = ::localTerms, onRetryPause = onRetryPause,
                readings = { readings },
            ) { summary, expectedRevisions ->
                if (!sameGroup()) return@writeVersionedPhoneSummary false
                vault.saveOwnSummary(summary.copy(aliasRevisions = aliases), expectedRevisions).also { saved ->
                    if (saved) vault.clearSummaryFailure(model, requireEnabled = true)
                }
            }
        }, onFailure = { (_, _, attempt), error ->
            if (error.error == SummaryError.REFUSED) {
                vault.rememberRefusal(model, attempt.key)
            } else {
                fail(model, error)
            }
        })
    }

    private fun groups(now: Long): List<SummaryGroup> = vault.summaryGroups(now - SummaryRules.WINDOW_MS)

    private fun refusalKey(g: SummaryGroup, revisions: Map<String, String>, aliases: Map<String, List<String>>) =
        summaryRefusalKey(g.recordIds.map { id -> id to revisions[id]?.takeUnless { it == id } }) +
            g.recordIds.flatMap { aliases[it].orEmpty() }.joinToString("-")

    private data class Pending(
        val group: SummaryGroup, val input: SummaryChunks, val attempt: SummaryAttempt, val revisions: Map<String, String>,
        val aliases: Map<String, List<String>>,
    )

    private fun todo(now: Long, audio: AudioController, refused: Set<String>): List<Pending> {
        val groups = groups(now)
        val excluded = vault.summaryExclusions(groups.flatMap { it.recordIds })
        val eligible = eligiblePhoneSummaryGroups(groups, vault.ownSummaries(), excluded, now)
        backoff.retain(eligible.map { it.id }.toSet())
        val roots = eligible.flatMap { it.recordIds }
        val edits = vault.summaryCorrections(roots).mapValues { it.value.id }
        val aliases = vault.summaryAliasRevisions(roots)
        val ordered = eligible.sortedByDescending { it.start }.map { it to SummaryAttempt(it.id, refusalKey(it, edits, aliases)) }
        // Freeze eligibility before writing. Render transcripts only for work this round can try.
        return backoff.orderedReady(ordered, now) { it.second }.asSequence().mapNotNull { (g, attempt) ->
            if (attempt.key in refused) return@mapNotNull null
            // Vault serializes corrections with this read. Never wait for the audio thread while holding its lock.
            val (revisions, records, aliasVersions) = synchronized(vault) {
                val revisions = vault.summaryInputRevisions(g.recordIds) ?: return@mapNotNull null
                val names = vault.summaryAliases(g.recordIds)
                val nameVersions = names.mapValues { (_, labels) -> labels.values.map(ParticipantAlias::revision) }
                val key = refusalKey(g, revisions, nameVersions)
                if (key != attempt.key) return@mapNotNull null
                val selected = vault.summaryRecords(revisions.keys + revisions.values)
                val records = g.recordIds.map { id ->
                    val record = selected[id] ?: return@mapNotNull null
                    val revision = revisions.getValue(id)
                    val correction = if (revision == id) null else selected[revision] ?: return@mapNotNull null
                    SummaryTranscript(record, correction, names[id].orEmpty())
                }
                Triple(revisions, records, nameVersions)
            }
            val turns = summaryGroupTurns(records) { originals ->
                runCatching {
                    audio.transcriptDetails(originals, includeAudio = false).get().mapValues { it.value.body }
                }.getOrDefault(emptyMap())
            }
            if (summarySpeechUnits(turns) < SummaryRules.MIN_CHARS) return@mapNotNull null
            val input = summaryChunks(turns)
            if (input.chunks.isEmpty()) null else Pending(g, input, attempt, revisions, aliasVersions)
        }.take(SummaryRules.PER_ROUND).toList()
    }

    private suspend fun fail(model: SummaryModel, failure: SummaryFailure) {
        currentCoroutineContext().ensureActive()
        synchronized(vault) {
            val state = vault.summaryModel()?.takeIf { it.usesSummaryModel(model) } ?: return
            val now = System.currentTimeMillis()
            state.recordSummaryFailure(failure, now)
            vault.saveSummaryModel(state)
        }
    }

    companion object {
        private val lock = Mutex()
        private val backoff = SummaryBackoff()
        fun clearBackoff() { backoff.clearAll() }
    }
}

private class StaleSummaryInput : Exception()
private class WithdrawnSummaryTerms : Exception()

internal fun eligiblePhoneSummaryGroups(
    groups: List<SummaryGroup>, ownSummaries: List<ConversationSummary>, excluded: Set<String>, now: Long,
): List<SummaryGroup> {
    val own = ownSummaries.map { it.recordIds.toSet() }.toSet()
    return groups.filter { group ->
        now - group.end in SummaryRules.GAP_MS..SummaryRules.WINDOW_MS && !group.private &&
            group.recordIds.none(excluded::contains) && group.recordIds.toSet() !in own
    }
}

internal suspend fun writeVersionedPhoneSummary(
    lock: Any, group: SummaryGroup, input: SummaryChunks, expectedRevisions: Map<String, String>, client: SummaryClient,
    active: () -> Boolean, currentRevisions: () -> Map<String, String>?,
    currentTerms: () -> Pair<SyncDestination, List<String>>?, localTerms: () -> List<String>,
    onRetryPause: (SummaryFailure) -> Unit,
    readings: () -> MandarinReadings? = { null },
    save: (ConversationSummary, Map<String, String>) -> Boolean,
): Boolean {
    if (group.private) return false
    val context = currentCoroutineContext()
    fun currentInput() = active() && currentRevisions() == expectedRevisions
    // Resample withdrawn terms once. If they change again during the retry, leave the scene for the next round.
    repeat(2) {
        context.ensureActive()
        if (!synchronized(lock) { currentInput() }) return false
        val backend = currentTerms()
        val terms = backend?.second ?: localTerms()
        fun checkTerms() {
            if (backend == null) return
            val current = currentTerms()
            if (current?.first != backend.first || !current.second.containsAll(terms)) throw WithdrawnSummaryTerms()
        }
        var pause: SummaryFailure? = null
        try {
            val saved = writePhoneSummary(lock, excluded = { !active() }, generate = {
                try {
                    client.summarize(group.start, group.end, input, { pause = it }, terms) {
                        context.ensureActive()
                        synchronized(lock) {
                            if (!currentInput()) throw StaleSummaryInput()
                            checkTerms()
                        }
                    }
                } catch (error: SummaryFailure) {
                    synchronized(lock) {
                        // A service-wide pause still applies if the transcript or its vocabulary just changed.
                        if (error.retryAfterMs > 0 && active()) throw error
                        if (!currentInput()) throw StaleSummaryInput()
                        checkTerms()
                        throw error
                    }
                }
            }) { written ->
                checkTerms()
                val spellingLines = input.chunks.flatMap { it.spellingLines.entries }.associate { it.toPair() }
                val spellings = resolveNameSpellings(written.nameSpellings, terms, spellingLines, readings = readings)
                val spelled = acceptedSpellingPairs(spellings, spellingLines)
                val summary = ConversationSummary(group.id, group.recordIds, group.start, group.end,
                    spellSummaryText(written.title, spelled), spellSummaryText(written.summary, spelled),
                    written.points.map { spellSummaryText(it.text, spelled) }, input.pointSources(written.points), nameSpellings = spellings)
                save(summary, expectedRevisions)
            }
            pause?.let { if (saved || active()) onRetryPause(it) }
            return saved
        } catch (_: StaleSummaryInput) {
            return false
        } catch (_: WithdrawnSummaryTerms) {
            // Discard the obsolete draft. A pause during the rewrite still precludes an immediate retry.
            pause?.let { throw it }
        }
    }
    return false
}

internal data class SummaryAttempt(val id: String, val key: String)

/** Local backoff only; a restart, a changed model, or changed conversation allows a new attempt. */
internal class SummaryBackoff {
    private data class Failure(
        val key: String, val count: Int, val at: Long, val until: Long,
        val serviceFailure: Boolean = false, val released: Boolean = false, val queueTail: Boolean = false,
    )
    private var model: SummaryModel? = null
    private var lang: AppLang? = null
    private val failures = mutableMapOf<String, Failure>()

    @Synchronized fun prepare(model: SummaryModel, lang: AppLang, now: Long) {
        if (this.model != model || this.lang != lang) failures.clear()
        this.model = model
        this.lang = lang
        failures.values.removeAll { now - it.at >= SummaryRules.WINDOW_MS }
    }

    @Synchronized fun retain(ids: Set<String>) { failures.keys.retainAll(ids) }

    private fun current(attempt: SummaryAttempt): Failure? {
        val failure = failures[attempt.id] ?: return null
        if (failure.key == attempt.key) return failure
        failures.remove(attempt.id)
        return null
    }

    @Synchronized fun <T> orderedReady(items: List<T>, now: Long, attemptOf: (T) -> SummaryAttempt): List<T> {
        val ready = mutableListOf<T>()
        val tail = mutableListOf<Pair<Long, T>>()
        for (item in items) {
            val failure = current(attemptOf(item))
            if (failure != null && failure.until > now) continue
            if (failure?.queueTail == true) tail += failure.at to item else ready += item
        }
        // Least recently tried first, or one conversation that never connects starves the rest of the tail.
        return ready + tail.sortedBy { it.first }.map { it.second }
    }

    @Synchronized fun clearTail(attempt: SummaryAttempt) {
        val previous = current(attempt) ?: return
        if (!previous.queueTail) return
        if (previous.count == 0) failures.remove(attempt.id)
        else failures[attempt.id] = previous.copy(queueTail = false)
    }

    @Synchronized fun moveToTail(attempt: SummaryAttempt, now: Long) {
        val previous = current(attempt) ?: Failure(attempt.key, 0, now, 0)
        failures[attempt.id] = previous.copy(at = now, serviceFailure = false, queueTail = true)
    }

    @Synchronized fun fail(attempt: SummaryAttempt, now: Long, serviceFailure: Boolean = false) {
        val hours = SummaryRules.FAILURE_BACKOFF_HOURS
        val previous = current(attempt)
        val count = ((previous?.count ?: 0) + 1).coerceAtMost(hours.size)
        failures[attempt.id] = Failure(attempt.key, count, now, now + hours[count - 1] * 3_600_000L,
            serviceFailure = serviceFailure, released = previous?.released == true)
    }

    @Synchronized fun saved(attempt: SummaryAttempt, now: Long) {
        failures.remove(attempt.id)
        for (entry in failures.entries) {
            val failure = entry.value
            if (failure.serviceFailure && !failure.released && failure.until > now) {
                entry.setValue(failure.copy(until = 0, released = true))
            }
        }
    }

    @Synchronized fun clear(id: String) { failures.remove(id) }
    @Synchronized fun clearAll() { failures.clear() }

    @Synchronized fun isEmpty(): Boolean = failures.isEmpty()
}

internal suspend fun <T> writePhoneSummaries(
    pending: List<T>, backoff: SummaryBackoff, attemptOf: (T) -> SummaryAttempt,
    active: () -> Boolean, write: suspend (T, (SummaryFailure) -> Unit) -> Boolean,
    onFailure: suspend (T, SummaryFailure) -> Unit, clock: () -> Long = System::currentTimeMillis,
): Int {
    var written = 0
    var consecutiveServiceFailures = 0
    var consecutiveTimeouts = 0
    for (item in pending) {
        currentCoroutineContext().ensureActive()
        if (!active()) break
        val attempt = attemptOf(item)
        var retryPause: SummaryFailure? = null
        try {
            if (write(item) { retryPause = it }) {
                written++
                backoff.saved(attempt, clock())
            } else backoff.clearTail(attempt)
            consecutiveServiceFailures = 0
            consecutiveTimeouts = 0
        } catch (error: SummaryFailure) {
            consecutiveTimeouts = if (error.error == SummaryError.TIMEOUT) consecutiveTimeouts + 1 else 0
            // Keep each timed-out conversation's backoff so a pair of slow inputs cannot starve the queue.
            val pause = consecutiveTimeouts >= SummaryRules.CONSECUTIVE_SERVICE_FAILURES
            onFailure(item, if (pause) SummaryFailure(SummaryError.TIMEOUT, SERVICE_PAUSE_MS) else error)
            if (error.pausesRound) {
                backoff.clearTail(attempt)
                break
            }
            if (error.error == SummaryError.NETWORK && written == 0) {
                backoff.moveToTail(attempt, clock())
                break
            }
            val serviceFailure = error.error == SummaryError.TIMEOUT || error.error == SummaryError.SERVER
            consecutiveServiceFailures = if (serviceFailure) consecutiveServiceFailures + 1 else 0
            if (error.error == SummaryError.REFUSED) backoff.clear(attempt.id)
            else backoff.fail(attempt, clock(), serviceFailure)
            if (consecutiveServiceFailures >= SummaryRules.CONSECUTIVE_SERVICE_FAILURES) break
        }
        val pause = retryPause ?: continue
        onFailure(item, pause)
        break
    }
    return written
}

/** Check again under the lock that applies incoming exclusions before committing the model result. */
internal suspend fun writePhoneSummary(
    lock: Any, excluded: () -> Boolean, generate: suspend () -> WrittenSummary, save: (WrittenSummary) -> Boolean,
): Boolean {
    if (excluded()) return false
    val result = generate()
    currentCoroutineContext().ensureActive()
    return synchronized(lock) { !excluded() && save(result) }
}

internal class SummaryWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val app = applicationContext as TacitApp
        val written = PhoneSummarizer(app).run(inputData.getLong(RESUME_AT, 0))
        val until = app.vault.summaryModel()?.takeIf { it.optBoolean("enabled") }?.optLong("pausedUntil") ?: 0L
        val remaining = until - System.currentTimeMillis()
        // A periodic run can fall just before the deadline. Schedule a network-constrained wake-up as well.
        if (remaining > 0) {
            WorkManager.getInstance(app).enqueueUniqueWork("$TAG-resume-$until", ExistingWorkPolicy.KEEP,
                OneTimeWorkRequestBuilder<SummaryWorker>().setInitialDelay(remaining, MILLISECONDS)
                    .setInputData(workDataOf(RESUME_AT to until)).setConstraints(networkConstraints).addTag(TAG).build())
        }
        if (written > 0 && app.vault.syncConnection()?.optBoolean("removed") == false) top.jinso.tacit.sync.SyncWorker.enqueue(app)
        Result.success()
    }

    companion object {
        private const val PERIODIC = "tacit-summary-periodic"
        private const val TAG = "tacit-summary"
        private const val RESUME_AT = "resumeAt"
        private val networkConstraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** On while "AI 总结" is on: every 15 minutes, plus once now. */
        fun apply(context: Context, on: Boolean) {
            val work = WorkManager.getInstance(context)
            if (!on) { work.cancelAllWorkByTag(TAG); return }
            work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<SummaryWorker>(15, MINUTES).setConstraints(networkConstraints).addTag(TAG).build())
            work.enqueueUniqueWork("$TAG-now", ExistingWorkPolicy.KEEP,
                OneTimeWorkRequestBuilder<SummaryWorker>().setConstraints(networkConstraints).addTag(TAG).build())
        }
    }
}

internal fun summaryModelJson(enabled: Boolean, model: SummaryModel): JSONObject =
    JSONObject().put("enabled", enabled).put("base", model.base.trim()).put("model", model.model.trim()).put("key", model.key.trim())
        .put("reasoning_effort", model.reasoningEffort)


internal fun savedSummaryModel(previous: JSONObject?, draft: SummaryModel, turnOn: Boolean): JSONObject {
    val previousModel = previous?.summaryModelConfig()
    val hadValidConfig = previousModel != null && previousModel.model.isNotBlank() &&
        runCatching { SummaryClient.endpointOf(previousModel.base) }.isSuccess
    val enabled = turnOn || !hadValidConfig || previous?.optBoolean("enabled") == true
    return previous?.takeIf { previousModel == draft }?.put("enabled", enabled) ?: summaryModelJson(enabled, draft)
}

internal fun JSONObject.summaryModelConfig(): SummaryModel =
    SummaryModel(optString("base"), optString("model"), optString("key"), opt("reasoning_effort") as? String)

private fun JSONObject.usesSummaryModel(model: SummaryModel): Boolean =
    optBoolean("enabled") && summaryModelConfig() == model

/** A delayed wake-up belongs only to the pause that scheduled it. */
internal fun JSONObject.canStartSummary(now: Long, resumeAt: Long = 0): Boolean {
    val until = optLong("pausedUntil")
    return optBoolean("enabled") && until <= now && (resumeAt == 0L || resumeAt == until)
}

internal data class SummaryProblem(val error: SummaryError, val firstFailureAt: Long, val pausedUntil: Long) {
    val showAt: Long get() = if (error.needsUser) firstFailureAt else firstFailureAt + 60 * 60_000L
    fun messageAt(now: Long, strings: UiStrings, zone: ZoneId = ZoneId.systemDefault()): String? {
        if (pausedUntil > 0L && now >= pausedUntil && !error.needsUser) return null
        if (pausedUntil > now) {
            val label = when (error) {
                SummaryError.SERVER -> R.string.summary_waiting_busy
                SummaryError.TIMEOUT -> R.string.summary_waiting_timeout
                SummaryError.RATE_LIMIT -> R.string.organize_waiting_rate_limit
                SummaryError.QUOTA -> R.string.organize_waiting_quota
                else -> null
            }
            if (label != null) {
                val time = Instant.ofEpochMilli(pausedUntil).atZone(zone).format(DateTimeFormatter.ofPattern("HH:mm"))
                return strings.text(label, time)
            }
        }
        return if (now >= showAt) error.reason(strings) else null
    }
}

internal fun JSONObject.summaryProblem(): SummaryProblem? {
    val kind = optString("errorCategory")
    val firstFailureAt = optLong("firstFailureAt")
    return SummaryError.entries.firstOrNull { it.name == kind }
        ?.takeIf { has("firstFailureAt") }
        ?.let { SummaryProblem(it, firstFailureAt, optLong("pausedUntil")) }
}

internal fun JSONObject.recordSummaryFailure(failure: SummaryFailure, now: Long) {
    // Another request using this model may have started before the pause was recorded.
    if (optLong("pausedUntil") > now + failure.retryAfterMs) return
    val firstFailureAt = summaryProblem()?.firstFailureAt ?: now
    remove("error") // Upgrades may still have a legacy message containing an HTTP status.
    put("errorCategory", failure.error.name)
    put("firstFailureAt", firstFailureAt)
    if (failure.retryAfterMs > 0) put("pausedUntil", now + failure.retryAfterMs) else remove("pausedUntil")
}

/** Same records with the same corrections: a conversation edited afterwards is tried again. */
internal fun summaryRefusalKey(records: List<Pair<String, String?>>): String =
    MessageDigest.getInstance("SHA-256").digest(records.joinToString("\n") { (id, correction) -> "$id ${correction.orEmpty()}" }.toByteArray())
        .take(12).joinToString("") { "%02x".format(it) }

/** Conversations this model turned down. Saving a different model starts a new state, so they are tried again. */
internal fun JSONObject.refusedSummaries(): Set<String> = refusedList().toSet()

private fun JSONObject.refusedList(): List<String> = optJSONArray("refused")?.let { a -> (0 until a.length()).map(a::optString) }.orEmpty()

/** A refusal shows the address, model and key work, so it also clears an earlier failure. */
internal fun JSONObject.recordRefusal(key: String, now: Long = System.currentTimeMillis()) {
    if (optLong("pausedUntil") <= now) clearSummaryFailure()
    put("refused", JSONArray((refusedList() - key + key).takeLast(100)))
}

private fun Vault.rememberRefusal(model: SummaryModel, key: String) = synchronized(this) {
    val state = summaryModel()?.takeIf { it.usesSummaryModel(model) } ?: return@synchronized
    state.recordRefusal(key)
    saveSummaryModel(state)
}

internal fun JSONObject.clearSummaryFailure(): Boolean {
    val keys = listOf("error", "errorCategory", "firstFailureAt", "pausedUntil")
    val changed = keys.any(::has)
    keys.forEach(::remove)
    return changed
}

internal fun Vault.clearSummaryFailure(model: SummaryModel, requireEnabled: Boolean = false, onlyRetryable: Boolean = false) = synchronized(this) {
    val state = summaryModel() ?: return@synchronized
    if (requireEnabled && state.optLong("pausedUntil") > System.currentTimeMillis()) return@synchronized
    val needsUser = runCatching { SummaryError.valueOf(state.optString("errorCategory")).needsUser }.getOrDefault(false)
    if (onlyRetryable && needsUser) return@synchronized
    if (state.summaryModelConfig() == model && (!requireEnabled || state.optBoolean("enabled")) &&
        state.clearSummaryFailure()
    ) saveSummaryModel(state)
}
