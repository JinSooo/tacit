package top.jinso.tacit.audio

import org.json.JSONObject
import top.jinso.tacit.core.Ids
import top.jinso.tacit.sync.integer

/** Only accepts the local evidence and an already authenticated response. No network registration. */
internal class SegmentDeleteSync(private val engine: SegmentDeleteAudio, private val hub: String) {
    fun prepare(decision: JSONObject, owner: String, origin: String, root: String, manifest: String,
                generation: Long, blocks: List<SegmentDeleteBlock>, clip: String, frames: LongRange): SegmentProgress {
        val task = decision.getJSONArray("prepare").objects().single()
        check(decision.getString("state") == "preview" && task.getString("owner") == owner &&
            task.getString("origin") == origin && task.getString("root") == root && task.getString("revision") == root &&
            task.getString("manifest") == manifest && task.integer("generation") == generation)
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

    fun apply(entry: JSONObject, owner: String, prepared: SegmentProgress): SegmentProgress {
        check(entry.getString("target") == owner && entry.getString("role") == "recorder" &&
            entry.getString("op") == prepared.opId && prepared.hub == hub && prepared.phase == SegmentPhase.PREPARED)
        val seq = entry.integer("seq")
        check(seq > 0)
        val roots = entry.getJSONArray("roots").objects()
        val assignment = roots.associate { r ->
            check(r.getString("origin") == prepared.origin && r.integer("generation") == prepared.generation - 1 &&
                r.getString("proof") == prepared.manifestVersion)
            r.getString("root") to r.getJSONArray("fragments").objects().mapIndexed { n, part ->
                check(part.integer("ordinal") == n.toLong())
                part.getString("new_id") to part.getString("new_ref")
            }
        }
        check(assignment.size == roots.size)
        return engine.installReceipt(prepared, seq, assignment)
    }
}
