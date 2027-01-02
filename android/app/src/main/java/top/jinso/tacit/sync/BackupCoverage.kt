package top.jinso.tacit.sync

import java.time.Instant
import org.json.JSONObject
import top.jinso.tacit.data.ComputerBackup
import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.data.backupTimestamp

// Build a new allowlisted object. A profile also contains the account and the
// recovery key; neither is part of the device protocol.
internal fun phoneBackupReport(profile: () -> JSONObject?): JSONObject {
    fun report(mode: String) = JSONObject().put("version", 1).put("mode", mode)
    return try {
        val data = profile() ?: return report("off")
        val last = data.integer("last")
        val clips = data.integer("clips")
        val audio = data.get("audio") as Boolean
        require(last >= 0 && clips >= 0)
        report(if (audio) "audio" else "text").apply {
            if (last > 0) {
                put("last", backupTimestamp.format(Instant.ofEpochMilli(last)))
                if (audio) put("has_audio", clips > 0)
            }
            if (!data.isNull("issue") || data.optBoolean("audioCleanup")) put("problem", true)
        }
    } catch (_: Exception) { report("unknown") }
}

internal fun ComputerBackup.Companion.supportedBy(reply: JSONObject) =
    reply.opt("role") == "view" && reply.opt("backup_status").let { it == 1 || it == 1L }

// A successful direct round with an older computer invalidates a
// previous report. Relay receipts never refresh this observation.
internal fun ComputerBackup.Companion.observe(connection: JSONObject, response: JSONObject?, now: Long) {
    clear(connection)
    if (response == null || connection.opt("role") != "view") return
    val saved = JSONObject().put("observed", now)
    for (key in listOf("target", "last", "records", "problem")) saved.put(key, response.opt(key))
    if (saved.opt("target") == "drive") {
        DriveJoin.read(response.optJSONObject("join"), now)?.let { saved.put("join", it.json()) }
    }
    connection.put(FIELD, saved)
    if (read(connection) == null) connection.remove(FIELD)
}
