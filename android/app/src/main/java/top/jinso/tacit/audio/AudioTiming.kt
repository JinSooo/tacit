package top.jinso.tacit.audio

import org.json.JSONObject

/** Local counters belong to the encrypted clip. They expire with it, never enter a transcript or sync. */
internal enum class AudioStage {
    NO_MODEL, MODEL_PREPARATION, QUEUE, NEXT_CLIP, ANALYSIS, VOICE_SAMPLE, CONFIRMATION, PRESENCE,
    TRANSCRIPTION, RETRY, INTERRUPTED, PUBLISHED, NO_TEXT,
}

private const val TIMING = "stageTimes"

internal fun JSONObject.startAudioTiming(stage: AudioStage, now: Long) {
    put(TIMING, JSONObject().put("stage", stage.name).put("at", now))
}

private val stages = AudioStage.entries.associateBy { it.name }
internal fun JSONObject.audioStage(): AudioStage? =
    optJSONObject(TIMING)?.optString("stage")?.let(stages::get)

/** No invented waits for old, uninstrumented clips. Repeated observations never restart a wait. */
internal fun JSONObject.moveAudioStage(next: AudioStage, now: Long, interrupted: Boolean = false): Boolean {
    val timing = optJSONObject(TIMING) ?: return false
    val previous = audioStage() ?: return false
    if (previous == next || previous == AudioStage.PUBLISHED || previous == AudioStage.NO_TEXT) return false
    val since = timing.optLong("at", now)
    if (now < since) {
        remove(TIMING) // clock correction would otherwise give a spurious duration
        return true
    }
    val bucket = if (interrupted) AudioStage.INTERRUPTED else previous
    timing.put(bucket.name, timing.optLong(bucket.name) + now - since)
        .put("stage", next.name).put("at", now)
    return true
}

internal fun JSONObject.audioDurations(now: Long): Map<AudioStage, Long> {
    val timing = optJSONObject(TIMING) ?: return emptyMap()
    val stage = audioStage() ?: return emptyMap()
    return buildMap {
        for (phase in AudioStage.entries) {
            if (phase == AudioStage.PUBLISHED || phase == AudioStage.NO_TEXT) continue
            val live = if (phase == stage) (now - timing.optLong("at", now)).coerceAtLeast(0) else 0L
            val total = timing.optLong(phase.name) + live
            if (total > 0) put(phase, total)
        }
    }
}

/** One long clip counts once under its largest interval. Keep unpublished waits out of completion latency. */
internal fun audioTimingReport(clips: List<JSONObject>, now: Long): String {
    val published = clips.filter { it.audioStage() == AudioStage.PUBLISHED }.map { it.audioDurations(now) }
    val slow = published.filter { it.values.sum() > 300_000L }
    val pending = clips.mapNotNull { it.audioStage() }.filter { it != AudioStage.PUBLISHED && it != AudioStage.NO_TEXT }
    val primary = slow.groupingBy { it.maxByOrNull { entry -> entry.value }?.key }.eachCount()
    return buildString {
        appendLine("retained timed clips: published=${published.size} over5m=${slow.size} pending=${pending.size}")
        for (phase in AudioStage.entries) {
            val ms = published.mapNotNull { it[phase] }.sorted()
            val waiting = pending.count { it == phase }
            if (ms.isNotEmpty() || waiting != 0) {
                val p95 = ms.getOrNull((ms.size * 95 + 99) / 100 - 1)
                appendLine("${phase.name} n=${ms.size} p95_ms=${p95 ?: "na"} primary_over5m=${primary[phase] ?: 0} pending=$waiting")
            }
        }
    }.trimEnd()
}

/** An app open can advance the delayed worker. Report its policy separately from observed queueing. */
internal fun audioUploadReport(uploads: List<Pair<Long, Long>>): String {
    val delay = top.jinso.tacit.sync.NEW_RECORD_DELAY_MS
    fun p95(values: List<Long>) = values.sorted().getOrNull((values.size * 95 + 99) / 100 - 1)
    return "audio uploads n=${uploads.size} initial_delay_ms=$delay " +
        "queue_p95_ms=${p95(uploads.map { it.first }) ?: "na"} " +
        "send_to_receipt_p95_ms=${p95(uploads.map { it.second }) ?: "na"}"
}
