package top.jinso.tacit.backup

import org.json.JSONException
import org.json.JSONObject

private const val CLIPS_PER_SAMPLE = 4

// Only opaque point IDs and counts, committed with the phone's local receipt.
// Neither the archive format nor the recovery key depends on this cursor.
internal data class ArchiveAudit(
    val after: String, val round: Long, val checked: Int,
    val problems: Map<String, Long> = emptyMap(), val retry: Boolean = false,
) {
    val damaged get() = problems.keys.firstOrNull()
    override fun toString() = "ArchiveAudit(checked=$checked, warning=${damaged != null})"

    fun json() = JSONObject().put("after", after).put("round", round).put("checked", checked)
        .put("problems", JSONObject(problems)).put("retry", retry)

    companion object {
        fun read(row: JSONObject) = ArchiveAudit(
            row.getString("after"), row.getLong("round"), row.getInt("checked"),
            row.getJSONObject("problems").let { bad -> bad.keys().asSequence().associateWith { bad.getLong(it) } },
            row.getBoolean("retry"),
        ).also {
            val identifier = Regex("[0-9a-f]{64}")
            check(identifier.matches(it.after))
            check(it.checked in 0..(1 + CLIPS_PER_SAMPLE) && it.round in 0 until Long.MAX_VALUE)
            check(it.problems.all { (id, sample) -> identifier.matches(id) && sample in 0..it.round })
        }
    }
}

// Traverse keyed IDs instead of positions, which shift on every new backup.
// One previous manifest per run, one text block and up to four audio blocks.
// On the next sweep the sample moves within each immutable manifest.
internal fun auditArchive(
    prior: ArchiveAudit?, points: List<JSONObject>, manifest: (PhonePoint) -> JSONObject,
    checkBlock: (String, String) -> Unit,
): ArchiveAudit? {
    if (points.isEmpty()) return null
    val next = points.asSequence().filter { it.getString("id") > prior?.after.orEmpty() }
        .minByOrNull { it.getString("id") }
    val problems = prior?.problems.orEmpty()
    // A user-requested recheck targets the original failed sample. It must
    // neither reset the daily cursor nor clear failures in other points.
    val requested = if (prior?.retry == true) points.firstOrNull { it.getString("id") == prior.damaged } else null
    val point = (requested ?: next ?: points.minBy { it.getString("id") }).point()
    val after = if (requested == null) point.id else checkNotNull(prior).after
    val round = (prior?.round ?: 0) + if (requested == null && next == null) 1 else 0
    val sample = problems[point.id] ?: round
    var checked = 0
    try {
        val data = manifest(point)
        val text = data.getJSONArray("text")
        checkBlock("text", text.getString((sample % text.length()).toInt()))
        checked++
        val clips = data.getJSONArray("clips")
        val seen = mutableSetOf<String>()
        repeat(minOf(CLIPS_PER_SAMPLE, clips.length())) { offset ->
            val at = (sample % clips.length() * CLIPS_PER_SAMPLE + offset) % clips.length()
            val id = clips.getJSONObject(at.toInt()).getString("id")
            if (seen.add(id)) {
                checkBlock("pcm", id)
                checked++
            }
        }
        return ArchiveAudit(after, round, checked, problems - point.id)
    } catch (failure: CloudFailure) {
        // Transport, authentication and cancellation still abort the job.
        // The writer rechecks the live grant, epoch and index before commit.
        if (failure.issue !in setOf(CloudIssue.MISSING, CloudIssue.INVALID, CloudIssue.CHANGED)) throw failure
    } catch (_: JSONException) { /* A malformed historical manifest is not a clean sample. */ }
    return ArchiveAudit(after, round, checked, problems + (point.id to sample))
}
