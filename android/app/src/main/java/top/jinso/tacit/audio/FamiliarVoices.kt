package top.jinso.tacit.audio

import java.util.concurrent.CompletableFuture
import top.jinso.tacit.data.ConversationPointSource

/** A single tap on a numbered speaker scopes all work to the local ledger.
 * Playback and inference use the same selection. No samples are cached. */
internal class FamiliarVoices(private val runtime: AudioRuntime) {
    private val vault get() = runtime.app.vault
    val changes: kotlinx.coroutines.flow.StateFlow<Long> get() = vault.changes

    private fun sources(local: LocalRecordings, requests: List<Pair<String, Int>>): Map<Pair<String, Int>, VoiceSource> {
        if (requests.isEmpty() || local.store !== runtime.store || !runtime.canEditRecording()) return emptyMap()
        val records = requests.map { it.first }.distinct().mapNotNull { root ->
            vault.voiceRecord(root)?.let { root to it.body }
        }.toMap()
        if (records.isEmpty()) return emptyMap()
        val now = System.currentTimeMillis()
        val details = local.ledger.renderDetails(records, runtime.voiceprint(), runtime.retentionDays(), now,
            vault::hasPlayableAudioTranscript)
        return buildMap {
            for ((root, line) in requests) {
                val original = records[root] ?: continue
                val detail = details[root] ?: continue
                FamiliarVoice.source(root, original, detail, line, now)?.let { put(root to line, it) }
            }
        }
    }

    private fun source(local: LocalRecordings, root: String, anchor: Int) =
        sources(local, listOf(root to anchor))[root to anchor]

    private fun rows(local: LocalRecordings, entries: List<VoiceEntry>): List<VoiceRow> {
        val samples = sources(local, entries.map { it.root to it.anchor })
        return entries.map { entry -> VoiceRow(entry.id, entry.name, entry.start,
            samples[entry.root to entry.anchor]?.takeIf { it.participant == entry.participant }) }
    }

    fun list(picking: Boolean = false): CompletableFuture<List<VoiceRow>> = runtime.readRecordings { local ->
        rows(local, vault.savedVoices(picking = picking))
    }

    fun edit(row: VoiceRow, replacement: String?) = runtime.read {
        vault.editVoice(row.id, row.name, replacement)
    }

    private class Clip(val samples: FloatArray, val deadline: Long?)
    private fun clip(local: LocalRecordings, sample: VoiceSource): Clip {
        val days = runtime.retentionDays()
        check(source(local, sample.root, sample.anchor) == sample)
        val pcm = FloatArray(sample.parts.sumOf { it.count })
        val original = local.store.pcm(sample.parts.first().clip.clipId)
        try {
            var cursor = 0
            var deadline: Long? = null
            for ((part, count) in sample.parts) {
                val retained = checkNotNull(local.ledger.retainedUtterance(part, days, vault::hasPlayableAudioTranscript))
                retained.expiresAt?.let { deadline = minOf(deadline ?: it, it) }
                val utterance = local.store.joinAudio(original, part.startSample, part.endSample, part.continuation)
                try { utterance.copyInto(pcm, cursor, 0, count) } finally { utterance.fill(0f) }
                cursor += count
            }
            return Clip(pcm, deadline)
        } catch (e: Throwable) {
            pcm.fill(0f)
            throw e
        } finally {
            original.fill(0f)
        }
    }

    /** Run the offline extractor on the serial reader, outside the audio lock.
     * The live transcriber may be using its own engine concurrently. */
    private fun embedding(input: Clip): FloatArray = try {
        val folder = checkNotNull(runtime.models.current())
        LocalSpeechEngine(runtime.context, folder).use { model ->
            checkNotNull(model.embedding(input.samples)?.let(FamiliarVoice::unit))
        }
    } finally { input.samples.fill(0f) }

    fun review(line: ConversationPointSource, compare: Boolean): CompletableFuture<VoiceReview?> =
        runtime.readRecordingsThen { local ->
            if (line.recordId != line.revisionId) return@readRecordingsThen { null }
            val sample = source(local, line.recordId, line.lineIndex) ?: return@readRecordingsThen { null }
            checkNotNull(runtime.models.current())
            val entries = vault.savedVoices(withVectors = compare, comparingTo = sample.root)
            val known = entries.any { it.root == sample.root && it.participant == sample.participant }
            val others = if (known || !compare) emptyList() else entries.filter { it.root != sample.root }
            if (others.isEmpty()) return@readRecordingsThen { VoiceReview(sample, known, null, entries.isNotEmpty()) }
            val input = clip(local, sample)
            return@readRecordingsThen {
                val best = FamiliarVoice.closest(embedding(input), others)
                synchronized(runtime.lock) {
                    check(source(local, sample.root, sample.anchor) == sample)
                    val match = best?.let { winner ->
                        val active = vault.savedVoices(comparingTo = sample.root).filter { it.id == winner.id && it.name == winner.name }
                        rows(local, active).singleOrNull()
                    }
                    VoiceReview(sample, known, match, entries.any { it.id != match?.id })
                }
            }
        }

    fun teach(line: ConversationPointSource, expected: String?, name: String, scene: Set<String>, sample: VoiceSource) =
        runtime.readRecordingsThen { local ->
            check(line.recordId == line.revisionId && line.recordId == sample.root && line.lineIndex == sample.anchor)
            val input = clip(local, sample)
            return@readRecordingsThen {
                val prepared = PreparedVoice(sample, embedding(input))
                synchronized(runtime.lock) {
                    check(input.deadline?.let { it > System.currentTimeMillis() } != false)
                    check(source(local, sample.root, sample.anchor) == sample)
                    vault.setParticipantAlias(sample.root, line.revisionId, sample.anchor, expected, name, scene, prepared)
                }
            }
        }

    fun play(sample: VoiceSource, savedId: String?, owner: Any): CompletableFuture<Unit> {
        val first = sample.parts.first().clip
        val request = runtime.playback.toggle(sample.key, owner, first) ?: return CompletableFuture.completedFuture(Unit)
        return runtime.readRecordings { local ->
            if (!runtime.playback.isActive(request)) return@readRecordings
            runtime.playback.selectClip(request, first.clipId, sample.parts.last().clip.continuation?.clipId)
            val input = clip(local, sample)
            try {
                synchronized(vault) {
                    if (savedId != null) check(vault.savedVoices().any {
                        it.id == savedId && it.root == sample.root && it.anchor == sample.anchor && it.participant == sample.participant
                    })
                    check(vault.hasPlayableAudioTranscript(first.clipId, first.recordId) && vault.voiceRecord(sample.root) != null)
                    check(runtime.canEditRecording() && runtime.playback.isActive(request))
                    runtime.play(request, input.samples, input.deadline)
                }
            } finally { input.samples.fill(0f) }
        }.whenComplete { _, error -> if (error != null) runtime.playback.finish(request) }
    }
}
