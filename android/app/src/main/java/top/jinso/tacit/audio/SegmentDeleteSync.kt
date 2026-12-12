package top.jinso.tacit.audio

import org.json.JSONObject
import top.jinso.tacit.core.Ids

/** Storage may not depend on the sync package (scripts/architecture.test.ts), so parse integers here. */
private fun JSONObject.wholeNumber(key: String): Long = when (val value = get(key)) {
    is Int -> value.toLong()
    is Long -> value
    else -> error("Expected integer: $key")
}

/** Only accepts the local evidence and an already authenticated response. No network registration. */
internal class SegmentDeleteSync(private val engine: SegmentDeleteAudio, private val hub: String) {
    fun prepare(decision: JSONObject, owner: String, origin: String, root: String, manifest: String,
                generation: Long, blocks: List<SegmentDeleteBlock>, clip: String, frames: LongRange): SegmentProgress {
        val task = decision.getJSONArray("prepare").objects().single()
        check(decision.getString("state") == "preview" && task.getString("owner") == owner &&
            task.getString("origin") == origin && task.getString("root") == root && task.getString("revision") == root &&
            task.getString("manifest") == manifest && task.wholeNumber("generation") == generation)
        val samples = task.getJSONArray("samples").objects().single().getJSONArray("range")
        check(samples.length() == 2 && samples.getLong(0) == frames.first && samples.getLong(1) == frames.last + 1)
        val keep = task.getJSONArray("keep")
        val parts = List(keep.length()) { i ->
            val lines = keep.getJSONArray(i)
            SegmentFragment(Ids.next(), Ids.next(), List(lines.length(), lines::getInt))
        }
        val plan = SegmentDeletePlan(hub, decision.getString("op"), origin, manifest, generation,
            generation + 1, frames, blocks, listOf(SegmentRoot(root, clip, parts)))
        return engine.prepare(plan)
    }

    /** Authenticate all targets against one frozen microphone run, including every cross-block continuation. */
    fun prepare(decision: JSONObject, owner: String, recording: SegmentRecording): SegmentProgress {
        val tasks = decision.getJSONArray("prepare").objects()
        val first = tasks.first()
        val cut = first.getJSONArray("cut").let { SegmentSpan(it.getLong(0), it.getLong(1)) }
        val frames = SegmentTrack(recording.anchors).samples(cut)
        val targets = recording.roots.filter { it.span.intersects(cut) }
        check(targets.size == tasks.size)
        val roots = targets.map { source ->
            val id = source.record.id
            val task = tasks.single { it.getString("root") == id }
            check(task.getString("owner") == owner && task.getString("origin") == recording.origin &&
                task.getString("revision") == id && task.wholeNumber("generation") == 0L &&
                task.getString("manifest") == recording.manifest && task.getString("audio") == "mapped" &&
                task.getJSONArray("cut").toString() == first.getJSONArray("cut").toString())
            val samples = task.getJSONArray("samples").objects().single()
            val range = samples.getJSONArray("range")
            val overlap = SegmentSpan(maxOf(cut.start, source.span.start), minOf(cut.until(), source.span.until()))
            val local = SegmentTrack(recording.anchors).samples(overlap)
            check(samples.getString("id") == recording.origin && range.getLong(0) == local.first &&
                range.getLong(1) == local.last + 1)
            val keep = task.getJSONArray("keep")
            val parts = List(keep.length()) { i ->
                val group = keep.getJSONArray(i)
                SegmentFragment(Ids.next(), Ids.next(), List(group.length(), group::getInt))
            }
            check(parts.flatMap { it.lines } == source.lines.indices.filterNot { source.lines[it].intersects(cut) })
            SegmentRoot(id, source.clip, parts)
        }
        return engine.prepare(SegmentDeletePlan(hub, decision.getString("op"), recording.origin,
            recording.manifest, 0, 1, frames, recording.blocks, roots))
    }

    fun apply(entry: JSONObject, owner: String, prepared: SegmentProgress): SegmentProgress {
        check(entry.getString("target") == owner && entry.getString("role") == "recorder" &&
            entry.getString("op") == prepared.opId && prepared.hub == hub && prepared.phase == SegmentPhase.PREPARED)
        val seq = entry.wholeNumber("seq")
        check(seq > 0)
        val roots = entry.getJSONArray("roots").objects()
        val assignment = roots.associate { r ->
            check(r.getString("origin") == prepared.origin && r.wholeNumber("generation") == prepared.generation - 1 &&
                r.getString("proof") == prepared.manifestVersion)
            r.getString("root") to r.getJSONArray("fragments").objects().mapIndexed { n, part ->
                check(part.wholeNumber("ordinal") == n.toLong())
                part.getString("new_id") to part.getString("new_ref")
            }
        }
        check(assignment.size == roots.size)
        return engine.installReceipt(prepared, seq, assignment)
    }
}
