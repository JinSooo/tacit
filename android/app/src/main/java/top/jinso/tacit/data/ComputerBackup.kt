package top.jinso.tacit.data

import java.time.Instant
import java.time.format.DateTimeFormatterBuilder
import org.json.JSONObject
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.requireLong

internal val backupTimestamp = DateTimeFormatterBuilder().appendInstant(3).toFormatter()
internal val driveId = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

private fun JSONObject.lastMillis(): Long? {
    if (!has("last")) return null
    val iso = get("last") as String
    val time = Instant.parse(iso)
    require(backupTimestamp.format(time) == iso)
    return time.toEpochMilli()
}

// Only the computer chooses the directory. Never display or persist a supplied path.
internal data class DriveJoin(
    val slot: String, val last: Long? = null, val bytes: Long? = null, val archiveSession: String? = null,
) {
    init {
        require(driveId.matches(slot))
        require(archiveSession == null || archiveId.matches(archiveSession))
    }
    val file get() = "Phone-${slot.take(8)}.tacit-phone"

    fun json() = JSONObject().put("slot", slot).put("file", file)
        .put("last", last?.let { backupTimestamp.format(Instant.ofEpochMilli(it)) }).put("bytes", bytes)
        .apply { if (archiveSession != null) put("archive", true).put("archive_session", archiveSession) }

    companion object {
        private val archiveId = Regex("[0-9a-f]{64}")

        fun read(data: JSONObject?, now: Long): DriveJoin? {
            if (data == null) return null
            return runCatching {
                // Old computers and invalid offers still support the daily file.
                val archive = (data.opt("archive_session") as? String)
                    ?.takeIf { data.opt("archive") == true && archiveId.matches(it) }
                val join = DriveJoin(data.get("slot") as String, data.lastMillis(),
                    if (data.has("bytes")) data.requireLong("bytes") else null, archive)
                require(data.opt("file") == join.file && (join.bytes == null || join.bytes >= 0))
                require(join.last == null || join.last in 1..(now + 600_000))
                join
            }.getOrNull()
        }
    }
}

internal data class DriveTarget(val destination: SyncDestination, val slot: String) {
    init { require(driveId.matches(slot)) }
    val file get() = DriveJoin(slot).file
}

internal fun JSONObject?.driveTarget(): DriveTarget? {
    val destination = liveDestination() ?: return null
    if (!Ids.androidDevice.matches(destination.device)) return null
    return ComputerBackup.read(this)?.join?.let { DriveTarget(destination, it.slot) }
}

// Last direct observation stored with this pairing. A revoked grant must
// stay revoked even when a sync saves an older connection snapshot.
internal data class ComputerBackup(
    val target: String, val last: Long?, val records: Long?, val problem: Boolean, val observed: Long,
    val join: DriveJoin? = null,
) {
    companion object {
        internal const val FIELD = "computerBackup"

        fun clear(connection: JSONObject) = connection.remove(FIELD) != null

        fun withdrawJoin(connection: JSONObject) {
            connection.optJSONObject(FIELD)?.remove("join")
        }

        // A transfer can learn of revocation while an ordinary round still
        // holds an older copy. Only a fresh direct observation can offer again.
        fun retainWithdrawal(before: JSONObject, pending: JSONObject) {
            val previous = before.optJSONObject(FIELD) ?: return
            if (!previous.has("join") && previous.opt("observed") == pending.optJSONObject(FIELD)?.opt("observed"))
                withdrawJoin(pending)
        }

        fun read(connection: JSONObject?): ComputerBackup? {
            if (connection == null || connection.optBoolean("removed") || connection.opt("role") != "view") return null
            val data = connection.optJSONObject(FIELD) ?: return null
            return runCatching {
                val target = data.get("target") as String
                require(target in setOf("off", "drive", "folder", "cloud"))
                val last = data.lastMillis()
                val records = if (data.has("records")) data.requireLong("records") else null
                val problem = if (data.has("problem")) data.get("problem") as Boolean else false
                val observed = data.requireLong("observed")
                require(observed > 0 && (last == null || last in 1..(observed + 300_000)))
                require(records == null || last != null && records >= 0)
                require(target != "off" || last == null && !problem)
                val join = if (target == "drive") DriveJoin.read(data.optJSONObject("join"), observed) else null
                ComputerBackup(target, last, records, problem, observed, join)
            }.getOrNull()
        }
    }
}
