package top.jinso.tacit.ui

import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.audio.audioContinuation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.DeletionImpact
import top.jinso.tacit.data.LocalActivityDescription
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.TimelineSnapshot
import top.jinso.tacit.sync.localDays
import top.jinso.tacit.sync.objects
import java.time.Instant
import java.time.ZoneId

internal data class LocalActivityTarget(val roots: Set<String>, val private: Boolean)

internal fun AudioConversationRow.activityTarget() =
    LocalActivityTarget(records.mapTo(linkedSetOf(), HistoryRecord::id), private)

internal fun mixedActivityRoots(days: Collection<LocalTimelineDay>, localRoots: Set<String>): Set<String> =
    days.asSequence().flatMap { it.entries.asSequence() }.map { it.item.recordIds }
        .filter { roots -> roots.any { it !in localRoots } }
        .flatMap { roots -> roots.asSequence().filter { it in localRoots } }.toSet()

internal fun PhoneTimelineEntry.editableActivity(
    localRoots: Set<String>, mixedRoots: Set<String>,
): LocalActivityTarget? = (this as? PhoneTimelineEntry.Local)?.row?.activityTarget()?.takeIf { target ->
    target.roots.isNotEmpty() && target.roots.all { it in localRoots && it !in mixedRoots }
}

internal fun currentLocalActivity(
    previous: LocalActivityTarget, rows: List<AudioConversationRow>, localRoots: Set<String>, mixedRoots: Set<String>,
): AudioConversationRow? = rows.singleOrNull { row -> row.records.any { it.id in previous.roots } }
    ?.takeIf { PhoneTimelineEntry.Local(it).editableActivity(localRoots, mixedRoots) != null }

internal fun localActivityDescriptions(
    rows: List<AudioConversationRow>, descriptions: List<LocalActivityDescription>,
): Map<String, String> {
    if (descriptions.isEmpty()) return emptyMap()
    val byRoot = rows.flatMap { row -> row.records.map { it.id to row } }.groupBy({ it.first }, { it.second })
    return descriptions.mapNotNull { edit ->
        val row = edit.roots.flatMap { byRoot[it].orEmpty() }.distinct().singleOrNull() ?: return@mapNotNull null
        edit.text.takeIf { row.activityTarget().roots.containsAll(edit.roots) }?.let { row.key to it }
    }.groupBy({ it.first }, { it.second }).mapNotNull { (key, texts) ->
        texts.singleOrNull()?.let { key to it }
    }.toMap()
}

internal fun Vault.localActivityText(): Map<String, HistoryRecord> =
    localConversationRecords().associate { (record, correction) ->
        val visible = record.withCorrectionPrivacy(correction)
        record.id to if (correction == null) visible else visible.copy(body = correction.body)
    }

internal data class LocalActivityDeletePreview(
    val target: LocalActivityTarget, val description: String, val start: Long, val retainedAudio: Int,
    val unknownRange: Boolean, val impact: DeletionImpact,
) {
    fun matches(other: LocalActivityDeletePreview) = target == other.target && retainedAudio == other.retainedAudio &&
        unknownRange == other.unknownRange && impact == other.impact
}

internal sealed interface LocalActivityDeletion {
    data object Gone : LocalActivityDeletion
    data class Changed(val preview: LocalActivityDeletePreview) : LocalActivityDeletion
    data object Done : LocalActivityDeletion
    data object AudioPending : LocalActivityDeletion
}

/** All writes re-read the ledger and Vault under the same locks used by audio processing. */
internal class LocalActivityActions(private val app: TacitApp) {
    private val runtime by lazy { AudioRuntime.get(app) }

    fun rewrite(target: LocalActivityTarget, description: String) = runtime.change {
        synchronized(runtime.lock) {
            withCurrent(target) { vault, current ->
                if (current?.row?.activityTarget() != target) false
                else {
                    vault.saveLocalActivityDescription(target.roots, description)
                    true
                }
            }
        }
    }

    fun previewDelete(target: LocalActivityTarget) = runtime.read {
        synchronized(runtime.lock) {
            runtime.requireInitialized()
            withCurrent(target) { vault, current -> current?.let { preview(vault, it) } }
        }
    }

    fun delete(confirmed: LocalActivityDeletePreview) = runtime.change {
        synchronized(runtime.lock) {
            val removed = withCurrent(confirmed.target) { vault, selection ->
                val current = preview(vault, selection ?: return@change LocalActivityDeletion.Gone)
                if (!confirmed.matches(current)) return@change LocalActivityDeletion.Changed(current)
                vault.deleteLocalActivityRecords(current.target.roots)
            }
            runtime.markActivityAudioPendingLocked()
            // Projection cache access can call back into Vault. Release the Vault lock before withdrawing.
            // A failed cache write clears the cache. Timeline ingestion also checks the durable tombstones.
            runCatching { app.sync.withdrawTimelineRecords(removed) }
            try {
                runtime.finishActivityAudioDeletionLocked()
                LocalActivityDeletion.Done
            } catch (_: Exception) {
                LocalActivityDeletion.AudioPending
            }
        }
    }

    fun retryAudioDeletion() = runtime.change { Unit }

    private data class Selection(val row: AudioConversationRow, val rows: List<AudioConversationRow>)

    /** The cache itself can query Vault, so take its monitor before the Vault monitor. */
    private inline fun <T> withCurrent(target: LocalActivityTarget, block: (Vault, Selection?) -> T): T =
        app.sync.withTimelineSnapshot { timeline ->
            val vault = app.vault
            synchronized(vault) { block(vault, selection(vault, target, timeline)) }
        }

    private fun selection(vault: Vault, target: LocalActivityTarget, timeline: TimelineSnapshot): Selection? {
        val text = vault.localActivityText()
        val rows = phoneConversationRows(runtime.queries.listConversations(), text)
        val days = if (vault.syncConnection().liveDestination() == null) emptyMap() else
            timeline.localDays(Instant.now(), ZoneId.systemDefault())
        return currentLocalActivity(target, rows, text.keys, mixedActivityRoots(days.values, text.keys))
            ?.let { Selection(it, rows) }
    }

    private fun preview(vault: Vault, selection: Selection): LocalActivityDeletePreview {
        val row = selection.row
        val target = row.activityTarget()
        val roots = target.roots
        val refs = vault.audioRecordRefs().mapNotNull { (root, ref) ->
            ref?.takeIf { root in roots }?.let { it to root }
        }.toMap()
        val clips = runtime.store.clips().filter { runtime.store.exists(it.audioClipId()) }
        val retained = clips.mapNotNullTo(mutableSetOf()) { refs[vault.audioSourceRef(it.audioClipId())] }
        for (clip in clips) {
            clip.optJSONArray("utterances")?.objects().orEmpty().map { it.optString("record") }
                .filterTo(retained) { it in roots }
        }
        for (text in runtime.store.transcripts()) {
            val root = text.getString("recordId")
            if (root in roots && (runtime.store.exists(text.getString("clipId")) ||
                    text.optJSONArray("utterances")?.objects().orEmpty().any { line ->
                        line.audioContinuation()?.let { runtime.store.exists(it.clipId) } == true
                    })) retained += root
        }
        val description = localActivityDescriptions(selection.rows, vault.localActivityDescriptions())[row.key]
            ?: row.phoneSummary(vault.summaries().indexByConversationRoot(), vault.summaryExclusions(roots))?.summary
            ?: telltaleSentence(row.records)
        val unknown = runtime.store.hasUnknownRecordingRange(roots) { vault.audioSourceRef(it) in refs }
        return LocalActivityDeletePreview(target, description, row.start, retained.size, unknown, vault.deletionImpact(roots))
    }
}
