package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject

/** Assigned by the authenticated plan. Indices refer to the published LF lines, not rendered UI rows. */
internal data class SegmentFragment(val id: String, val ref: String, val lines: List<Int>)
internal data class SegmentRoot(val id: String, val clip: String, val fragments: List<SegmentFragment>)

/** One closed, continuous recording. The caller verifies origin membership and completeness before freezing. */
internal data class SegmentDeletePlan(
    val hub: String, val opId: String, val origin: String, val manifestVersion: String,
    val oldGeneration: Long, val newGeneration: Long, val cut: LongRange,
    val blocks: List<SegmentDeleteBlock>, val roots: List<SegmentRoot>,
) {
    init {
        val fragments = roots.flatMap { it.fragments }
        val ids = roots.map { it.id } + fragments.map { it.id }
        val opaque = Regex("[A-Za-z0-9_:-]{1,160}")
        require((listOf(hub, opId, origin, manifestVersion) + fragments.map { it.ref }).all(opaque::matches))
        val ulid = Regex("[0-9A-HJKMNP-TV-Z]{26}")
        require(ids.all(ulid::matches))
        require(roots.isNotEmpty() && ids.distinct().size == ids.size && fragments.distinctBy { it.ref }.size == fragments.size)
        require(fragments.all { it.lines.isNotEmpty() && it.lines.first() >= 0 && it.lines.zipWithNext().all { (a, b) -> b == a + 1 } })
        require(oldGeneration >= 0 && newGeneration > oldGeneration && cut.first >= 0 && !cut.isEmpty() && cut.last < Long.MAX_VALUE)
        require(blocks.isNotEmpty() && blocks.distinctBy { it.id }.size == blocks.size)
        require(roots.all { root -> blocks.any { it.id == root.clip } })
        var cursor = cut.first
        for (block in blocks.sortedBy { it.first }) {
            require(block.first <= cursor || cursor > cut.last)
            cursor = maxOf(cursor, block.end)
        }
        require(cursor > cut.last)
    }

    // No text, path, sample data or plaintext digest is persisted in the journal.
    fun encode(): String = JSONObject().put("hub", hub).put("op", opId).put("origin", origin)
        .put("version", manifestVersion).put("old", oldGeneration).put("new", newGeneration)
        .put("from", cut.first).put("until", cut.last + 1)
        .put("blocks", JSONArray(blocks.map { JSONObject().put("id", it.id).put("first", it.first)
            .put("count", it.count).put("hash", it.ciphertext) }))
        .put("roots", JSONArray(roots.map { r -> JSONObject().put("id", r.id).put("clip", r.clip)
            .put("parts", JSONArray(r.fragments.map { f -> JSONObject().put("id", f.id).put("ref", f.ref)
                .put("lines", JSONArray(f.lines)) })) })).toString()

    companion object {
        fun decode(encoded: String): SegmentDeletePlan = with(JSONObject(encoded)) {
            SegmentDeletePlan(getString("hub"), getString("op"), getString("origin"), getString("version"),
                getLong("old"), getLong("new"), getLong("from") until getLong("until"),
                getJSONArray("blocks").objects().map {
                    SegmentDeleteBlock(it.getString("id"), it.getLong("first"), it.getInt("count"), it.getString("hash"))
                }, getJSONArray("roots").objects().map { r ->
                    SegmentRoot(r.getString("id"), r.getString("clip"), r.getJSONArray("parts").objects().map { f ->
                        val lines = f.getJSONArray("lines")
                        SegmentFragment(f.getString("id"), f.getString("ref"), List(lines.length(), lines::getInt))
                    })
                })
        }
    }
}

internal enum class SegmentPhase { STAGING, VERIFIED, PREPARED, ABORTED, COMMITTED, BLOCKED, SWITCHED, PURGING, CLEANED, ACKED }
internal data class SegmentProgress(
    val hub: String, val opId: String, val origin: String, val generation: Long, val manifestVersion: String,
    val phase: SegmentPhase, val seq: Long = 0,
)

/** The S adapter authenticates and binds the reply to the entire progress identity before returning it. */
internal sealed interface SegmentDecision {
    data object Abort : SegmentDecision
    data class Commit(val seq: Long) : SegmentDecision
}
