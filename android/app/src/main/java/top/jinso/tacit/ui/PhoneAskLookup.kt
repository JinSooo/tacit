package top.jinso.tacit.ui

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.ask.AskEvidenceChanged
import top.jinso.tacit.ask.AskInputVersion
import top.jinso.tacit.ask.AskReply
import top.jinso.tacit.ask.AskTurn
import top.jinso.tacit.ask.askPhone
import top.jinso.tacit.ask.phoneStatistics
import top.jinso.tacit.ask.statisticQuery
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.data.Vault
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.summary.SummaryClient
import top.jinso.tacit.summary.SummaryFailure
import top.jinso.tacit.summary.SummaryModel
import top.jinso.tacit.summary.recordSummaryFailure
import top.jinso.tacit.summary.summaryModelConfig
import java.time.Instant
import java.time.ZonedDateTime

internal fun JSONObject?.configuredAskModel(): SummaryModel? =
    this?.summaryModelConfig()?.takeIf {
        it.model.isNotBlank() && runCatching { SummaryClient.endpointOf(it.base) }.isSuccess
    }

internal suspend fun askPhoneConversations(
    vault: Vault, audio: AudioController, question: String, history: List<AskTurn>, language: AppLang, now: ZonedDateTime,
): AskReply? = withContext(Dispatchers.IO) {
    val initial = vault.summaryModel()
    val model = initial.configuredAskModel() ?: return@withContext null
    val request = statisticQuery(question, now.toLocalDate(), history.isNotEmpty())
    if (request != null) {
        val context = currentCoroutineContext()
        val index = loadPhoneConversationSearch(vault, audio)
        val readable = vault.askRevisions(index.versions.keys)
        val matches = index.askEvidence(request.query, now.zone, statisticKind = request.kind, readable = { item ->
            val current = readable[item.recordId]
            if (current != null && current != item.versionId) throw AskEvidenceChanged()
            current != null
        }) { context.ensureActive() }
        return@withContext phoneStatistics(request, language, now, matches, vault::hasCurrentInputs)
    }
    val pausedUntil = checkNotNull(initial).optLong("pausedUntil")
    if (pausedUntil > System.currentTimeMillis()) return@withContext AskReply(error = "rate_limited", until = Instant.ofEpochMilli(pausedUntil))
    var search: PhoneConversationSearch? = null
    val context = currentCoroutineContext()
    try {
        askPhone(question, history, language, now, model = { system, prompt, timeout ->
            val state = vault.summaryModel()
            if (state.configuredAskModel() != model) throw AskEvidenceChanged()
            val paused = state?.optLong("pausedUntil") ?: 0
            if (paused > System.currentTimeMillis()) throw PhoneAskPaused(paused)
            SummaryClient.askJson(model, language, system, prompt, timeout)
        }, search = { query ->
            val index = search ?: loadPhoneConversationSearch(vault, audio).also { search = it }
            index.askEvidence(query, now.zone, readable = {
                vault.summaryInputRevisions(listOf(it.recordId))?.get(it.recordId) == it.versionId
            }) { context.ensureActive() }
        }, stillReadable = { items ->
            vault.summaryModel().configuredAskModel() == model && vault.hasAskVersions(items)
        })
    } catch (paused: PhoneAskPaused) {
        AskReply(error = "rate_limited", until = Instant.ofEpochMilli(paused.until))
    } catch (failure: SummaryFailure) {
        if (failure.retryAfterMs > 0) synchronized(vault) {
            val state = vault.summaryModel()
            if (state != null && state.configuredAskModel() == model) {
                state.recordSummaryFailure(failure, System.currentTimeMillis())
                vault.saveSummaryModel(state)
            }
        }
        throw failure
    }
}

internal fun Vault.hasAskVersions(evidence: List<AskEvidence>): Boolean {
    if (evidence.isEmpty()) return true
    // Both boundary citations share the complete local statistics input list.
    return hasCurrentInputs(evidence.first().statisticInputs ?: evidence.map(AskEvidence::inputVersion))
}

private fun Vault.hasCurrentInputs(inputs: List<AskInputVersion>): Boolean = synchronized(this) {
    // Several excerpts may come from one version. Never let a later version mask a stale one.
    val current = askRevisions(inputs.map(AskInputVersion::recordId).distinct())
    val named = inputs.mapNotNull { if (it.participantRevision == null) null else it.recordId }.distinct()
    val aliases = summaryAliasRevisions(named)
    inputs.all { it.current(current, aliases) }
}

private class PhoneAskPaused(val until: Long) : Exception()
