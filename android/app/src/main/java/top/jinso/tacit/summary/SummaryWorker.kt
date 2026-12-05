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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.core.readableTranscript
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.i18n.speechUnits
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import java.security.MessageDigest
import java.util.concurrent.TimeUnit.MINUTES

/** Writes a summary for each finished conversation, like the Mac does, when the user turned on "AI 总结". */
internal class PhoneSummarizer(private val app: TacitApp) {
    private val vault get() = app.vault

    suspend fun run(now: Long = System.currentTimeMillis()): Int = lock.withLock {
        val state = vault.summaryModel()?.takeIf { it.optBoolean("enabled") } ?: return@withLock 0
        val model = state.summaryModelConfig()
        val paired = vault.syncConnection()?.optBoolean("removed") == false
        val lang = summaryLanguage(paired, app.prefs.hubLanguage, AppLocale.language(app))
        backoff.prepare(model, lang, now)
        val pending = todo(now, AudioController(app), state.refusedSummaries())
        if (pending.isEmpty()) {
            // Keep the retryable error while there is work waiting for its next attempt.
            if (backoff.isEmpty()) vault.clearSummaryFailure(model, requireEnabled = true, onlyRetryable = true)
            return@withLock 0
        }
        if (state.optLong("pausedUntil") > now) return@withLock 0
        val client = try {
            SummaryClient(model, lang)
        } catch (e: SummaryFailure) {
            fail(model, e)
            return@withLock 0
        }
        val context = currentCoroutineContext()
        writePhoneSummaries(pending, active = { vault.usesSummaryModel(model) }, write = { (group, input, key), onRetryPause ->
            fun currentInput(): Boolean = vault.usesSummaryModel(model) &&
                group.recordIds.all { id -> vault.get(id)?.let { it.sensitivity != "private" } == true } &&
                refusalKey(group) == key
            fun excluded() = vault.summaryExclusions(group.recordIds).isNotEmpty()
            val saved = try {
                writePhoneSummary(vault, excluded = ::excluded, generate = {
                    client.summarize(group.start, group.end, input, onRetryPause) {
                        context.ensureActive()
                        if (excluded() || !currentInput()) throw StaleSummaryInput()
                    }
                }) { summary ->
                    if (!currentInput()) return@writePhoneSummary false
                    vault.clearSummaryFailure(model, requireEnabled = true)
                    // A newly arrived record may change which records make up this conversation.
                    val current = groups(now).firstOrNull { it.id == group.id }
                    if (current?.recordIds != group.recordIds || current.private) return@writePhoneSummary false
                    vault.saveOwnSummary(ConversationSummary(group.id, group.recordIds, group.start, group.end,
                        summary.title, summary.summary, summary.points))
                }
            } catch (_: StaleSummaryInput) {
                false
            } catch (error: SummaryFailure) {
                if (excluded() || !currentInput()) false else throw error
            }
            if (saved) backoff.clear(group.id)
            saved
        }, onFailure = { (group, _, key), error ->
            if (error.error == SummaryError.REFUSED) {
                backoff.clear(group.id)
                vault.rememberRefusal(model, key)
            } else {
                fail(model, error)
            }
        }, onBackoff = { (group, _, key) ->
            backoff.fail(group.id, key, System.currentTimeMillis())
        })
    }

    private fun groups(now: Long): List<SummaryGroup> {
        val records = vault.list(source = Sources.AUDIO, limit = 20_000, from = now - SummaryRules.WINDOW_MS - SummaryRules.GAP_MS)
        return groupConversations(records) { r ->
            if (r.sensitivity == "private") r.sensitivity else latestCorrection(r.id)?.sensitivity ?: r.sensitivity
        }
    }

    private fun latestCorrection(id: String) = vault.corrections(id).maxWithOrNull(compareBy({ it.start }, { it.id }))

    private fun refusalKey(g: SummaryGroup) = summaryRefusalKey(g.recordIds.map { id -> id to latestCorrection(id)?.id })

    private data class Pending(val group: SummaryGroup, val input: SummaryChunks, val key: String)

    private fun todo(now: Long, audio: AudioController, refused: Set<String>): List<Pending> {
        val own = vault.ownSummaries().map { it.recordIds.toSet() }.toSet()
        val mac = vault.macSummaries().map { it.recordIds.toSet() }.toSet()
        val groups = groups(now)
        val excluded = vault.summaryExclusions(groups.flatMap { it.recordIds })
        val eligible = groups.filter { g ->
            now - g.end >= SummaryRules.GAP_MS && now - g.end <= SummaryRules.WINDOW_MS && !g.private &&
                g.recordIds.none(excluded::contains) && g.recordIds.toSet().let { it !in own && it !in mac }
        }
        backoff.retain(eligible.map { it.id }.toSet())
        // Lazy: rendering a long conversation takes seconds, so only the ones this round will write.
        return eligible.sortedByDescending { it.start }.asSequence().mapNotNull { g ->
            val key = refusalKey(g)
            if (key in refused || backoff.waiting(g.id, key, now)) return@mapNotNull null
            val turns = g.recordIds.mapNotNull(vault::get).sortedBy { it.start }.flatMap { r ->
                val body = latestCorrection(r.id)?.body
                    ?: readableTranscript(runCatching { audio.renderTranscript(r.id, r.body).get() }.getOrDefault(r.body))
                summaryTurns(r.start, body)
            }
            if (turns.sumOf { speechUnits(it.text) } < SummaryRules.MIN_CHARS) return@mapNotNull null
            val input = summaryChunks(turns)
            if (input.chunks.isEmpty()) null else Pending(g, input, key)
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

/** Local backoff only; a restart, a changed model, or changed conversation allows a new attempt. */
internal class SummaryBackoff {
    private data class Failure(val key: String, val count: Int, val at: Long, val until: Long)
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

    @Synchronized fun waiting(id: String, key: String, now: Long): Boolean {
        val failure = failures[id] ?: return false
        if (failure.key == key) return failure.until > now
        failures.remove(id)
        return false
    }

    @Synchronized fun fail(id: String, key: String, now: Long): () -> Unit {
        val hours = SummaryRules.FAILURE_BACKOFF_HOURS
        val previous = failures[id]
        val count = ((previous?.takeIf { it.key == key }?.count ?: 0) + 1).coerceAtMost(hours.size)
        val next = Failure(key, count, now, now + hours[count - 1] * 3_600_000L)
        failures[id] = next
        return {
            synchronized(this) {
                if (failures[id] === next) {
                    if (previous == null) failures.remove(id) else failures[id] = previous
                }
            }
        }
    }

    @Synchronized fun clear(id: String) { failures.remove(id) }
    @Synchronized fun clearAll() { failures.clear() }

    @Synchronized fun isEmpty(): Boolean = failures.isEmpty()
}

internal suspend fun <T> writePhoneSummaries(
    pending: List<T>, active: () -> Boolean, write: suspend (T, (SummaryFailure) -> Unit) -> Boolean,
    onFailure: suspend (T, SummaryFailure) -> Unit, onBackoff: (T) -> (() -> Unit),
): Int {
    var written = 0
    var consecutiveServiceFailures = 0
    val undoServiceFailures = mutableListOf<() -> Unit>()
    for (item in pending) {
        currentCoroutineContext().ensureActive()
        if (!active()) break
        var retryPause: SummaryFailure? = null
        try {
            if (write(item) { retryPause = it }) written++
            consecutiveServiceFailures = 0
        } catch (error: SummaryFailure) {
            onFailure(item, error)
            if (error.pausesRound || error.error == SummaryError.NETWORK) break
            val serviceFailure = error.error == SummaryError.TIMEOUT || error.error == SummaryError.SERVER
            consecutiveServiceFailures = if (serviceFailure) consecutiveServiceFailures + 1 else 0
            if (error.error != SummaryError.REFUSED) {
                val undo = onBackoff(item)
                if (serviceFailure) undoServiceFailures += undo
            }
            if (consecutiveServiceFailures >= SummaryRules.CONSECUTIVE_SERVICE_FAILURES) {
                undoServiceFailures.forEach { it() }
                break
            }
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
        if (PhoneSummarizer(app).run() > 0 && app.vault.syncConnection()?.optBoolean("removed") == false) top.jinso.tacit.sync.SyncWorker.enqueue(app)
        Result.success()
    }

    companion object {
        private const val PERIODIC = "tacit-summary-periodic"
        private const val TAG = "tacit-summary"
        private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** On while "AI 总结" is on: every 15 minutes, plus once now. */
        fun apply(context: Context, on: Boolean) {
            val work = WorkManager.getInstance(context)
            if (!on) { work.cancelAllWorkByTag(TAG); return }
            work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<SummaryWorker>(15, MINUTES).setConstraints(network).addTag(TAG).build())
            work.enqueueUniqueWork("$TAG-now", ExistingWorkPolicy.KEEP,
                OneTimeWorkRequestBuilder<SummaryWorker>().setConstraints(network).addTag(TAG).build())
        }
    }
}

internal fun summaryModelJson(enabled: Boolean, model: SummaryModel): JSONObject =
    JSONObject().put("enabled", enabled).put("base", model.base.trim()).put("model", model.model.trim()).put("key", model.key.trim())


internal fun savedSummaryModel(previous: JSONObject?, draft: SummaryModel, turnOn: Boolean): JSONObject {
    val previousModel = previous?.summaryModelConfig()
    val hadValidConfig = previousModel != null && previousModel.model.isNotBlank() &&
        runCatching { SummaryClient.endpointOf(previousModel.base) }.isSuccess
    val enabled = turnOn || !hadValidConfig || previous?.optBoolean("enabled") == true
    return previous?.takeIf { previousModel == draft }?.put("enabled", enabled) ?: summaryModelJson(enabled, draft)
}

internal fun JSONObject.summaryModelConfig(): SummaryModel =
    SummaryModel(optString("base"), optString("model"), optString("key"))

private fun JSONObject.usesSummaryModel(model: SummaryModel): Boolean =
    optBoolean("enabled") && summaryModelConfig() == model

private fun Vault.usesSummaryModel(model: SummaryModel): Boolean =
    summaryModel()?.usesSummaryModel(model) == true

internal data class SummaryProblem(val error: SummaryError, val firstFailureAt: Long) {
    val showAt: Long get() = if (error.needsUser) firstFailureAt else firstFailureAt + 60 * 60_000L
    fun messageAt(now: Long, strings: UiStrings): String? = if (now >= showAt) error.reason(strings) else null
}

internal fun JSONObject.summaryProblem(): SummaryProblem? {
    val kind = optString("errorCategory")
    val firstFailureAt = optLong("firstFailureAt")
    return SummaryError.entries.firstOrNull { it.name == kind }
        ?.takeIf { has("firstFailureAt") }
        ?.let { SummaryProblem(it, firstFailureAt) }
}

internal fun JSONObject.recordSummaryFailure(failure: SummaryFailure, now: Long) {
    val firstFailureAt = summaryProblem()?.firstFailureAt ?: now
    remove("error") // Upgrades may still have a legacy message containing an HTTP status.
    put("errorCategory", failure.error.name)
    put("firstFailureAt", firstFailureAt)
    if (failure.retryAfterMs > 0) put("pausedUntil", now + failure.retryAfterMs)
}

/** Same records with the same corrections: a conversation edited afterwards is tried again. */
internal fun summaryRefusalKey(records: List<Pair<String, String?>>): String =
    MessageDigest.getInstance("SHA-256").digest(records.joinToString("\n") { (id, correction) -> "$id ${correction.orEmpty()}" }.toByteArray())
        .take(12).joinToString("") { "%02x".format(it) }

/** Conversations this model turned down. Saving a different model starts a new state, so they are tried again. */
internal fun JSONObject.refusedSummaries(): Set<String> = refusedList().toSet()

private fun JSONObject.refusedList(): List<String> = optJSONArray("refused")?.let { a -> (0 until a.length()).map(a::optString) }.orEmpty()

/** A refusal shows the address, model and key work, so it also clears an earlier failure. */
internal fun JSONObject.recordRefusal(key: String) {
    clearSummaryFailure()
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
    val needsUser = runCatching { SummaryError.valueOf(state.optString("errorCategory")).needsUser }.getOrDefault(false)
    if (onlyRetryable && needsUser) return@synchronized
    if (state.summaryModelConfig() == model && (!requireEnabled || state.optBoolean("enabled")) &&
        state.clearSummaryFailure()
    ) saveSummaryModel(state)
}
