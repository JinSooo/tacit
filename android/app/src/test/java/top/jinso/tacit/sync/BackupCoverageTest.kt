package top.jinso.tacit.sync

import top.jinso.tacit.data.ComputerBackup
import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.data.driveTarget
import java.io.File
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BackupCoverageTest {
    @Test fun onlyADirectDriveOfferCanIdentifyThePairedDestinationAndDisplayItsDerivedFile() {
        val fixture = JSONObject(File("../../schema/fixtures/drive-transfer.json").readText())
        val sample = fixture.getJSONObject("join")
        val now = Instant.parse("2026-12-24T12:01:00Z").toEpochMilli()
        val connection = JSONObject().put("role", "view").put("hub", "blue").put("device", "android-aebagbaf")
        fun observe(join: JSONObject?, target: String = "drive"): DriveTarget? {
            ComputerBackup.observe(connection, JSONObject().put("target", target).put("join", join), now)
            return connection.driveTarget()
        }
        val join = checkNotNull(DriveJoin.read(sample, now))
        assertEquals(500L, join.bytes)
        assertEquals(now - 60_000, join.last)
        val valid = checkNotNull(observe(JSONObject(sample.toString()).put("path", "private-location")))
        assertEquals(sample.getString("file"), valid.file)
        assertEquals(join, ComputerBackup.read(connection)?.join)
        assertFalse(connection.toString().contains("private-location"))
        val offer = JSONObject(sample.toString()).put("archive", true).put("archive_session", "a".repeat(64))
        assertEquals(valid, observe(offer))
        assertEquals("a".repeat(64), ComputerBackup.read(connection)?.join?.archiveSession)
        for (invalid in listOf(offer.put("archive", false), JSONObject(sample.toString()).put("archive", true)
            .put("archive_session", "not-an-offer"))) {
            assertEquals(valid, observe(invalid))
            assertEquals(join, ComputerBackup.read(connection)?.join)
        }
        assertNull(connection.put("device", "agent-aebagbaf").driveTarget())
        assertNotEquals(valid, connection.put("device", "android-abcdefgh").driveTarget())
        assertNotEquals(valid, connection.put("device", "android-aebagbaf").put("hub", "green").driveTarget())
        connection.put("hub", "blue")
        val stale = JSONObject(connection.toString())
        ComputerBackup.withdrawJoin(connection)
        ComputerBackup.retainWithdrawal(connection, stale)
        assertNull(stale.driveTarget())
        ComputerBackup.observe(stale, JSONObject().put("target", "drive").put("join", sample), now + 1)
        ComputerBackup.retainWithdrawal(connection, stale)
        assertEquals(valid, stale.driveTarget())
        assertEquals(valid, observe(JSONObject().put("slot", join.slot).put("file", join.file)))
        for (target in listOf("off", "folder", "cloud")) assertNull(observe(sample, target))
        for ((key, value) in listOf("file" to "../${join.file}", "file" to "Phone-76543210.tacit-phone",
            "slot" to join.slot.uppercase(), "slot" to join.slot.replace("-4cde-", "-1cde-"),
            "slot" to join.slot.replace("-8fab-", "-ffab-"), "slot" to join.slot + "\n",
            "bytes" to -1, "bytes" to "500", "bytes" to 5.1, "last" to "2026-12-24T12:00:00Z",
            "last" to "2026-12-24T13:00:00.000Z", "last" to now)) {
            assertNull(observe(JSONObject(sample.toString()).put(key, value)))
            assertEquals("drive", ComputerBackup.read(connection)?.target)
            assertFalse(connection.getJSONObject("computerBackup").has("join"))
        }
        assertNull(observe(null))
        assertNull(connection.put("role", "collect").let { observe(sample) })
        assertNull(connection.put("role", "view").put("removed", true).let { observe(sample) })
    }

    @Test fun onlyASupportedViewingPairCanKeepAnObservation() {
        val connection = JSONObject().put("role", "view")
        val reply = JSONObject().put("role", "view").put("backup_status", 1)
        val state = JSONObject().put("target", "drive").put("last", "2027-01-01T00:00:00.000Z").put("records", 7)
        val now = Instant.parse("2027-01-01T00:00:00Z").toEpochMilli()
        assertTrue(ComputerBackup.supportedBy(reply))
        assertFalse(ComputerBackup.supportedBy(JSONObject().put("role", "view")))
        assertFalse(ComputerBackup.supportedBy(JSONObject().put("role", "collect").put("backup_status", 1)))
        ComputerBackup.observe(connection, state, now)
        assertEquals(7L, ComputerBackup.read(connection)?.records)
        assertTrue(RelayTimeline.directRole(connection, JSONObject().put("role", "collect")))
        assertNull(ComputerBackup.read(connection))
        RelayTimeline.directRole(connection, reply)
        assertNull(ComputerBackup.read(connection))
        ComputerBackup.observe(connection, state, now)
        assertTrue(RelayTimeline.directRole(connection, JSONObject()))
        assertNull(ComputerBackup.read(connection))
        ComputerBackup.observe(connection, state, now - 600_000)
        assertNull(ComputerBackup.read(connection))
        ComputerBackup.observe(connection, state.put("problem", JSONObject().put("unexpected", "discard")), now)
        assertNull(ComputerBackup.read(connection))
        assertFalse(connection.toString().contains("discard"))
    }

    @Test fun phoneProfileNeverLeavesTheDeviceAndMissingStatesStayUnknown() {
        val samples = JSONArray(File("../../schema/fixtures/backup-coverage.json").readText())
        for (i in 0 until samples.length()) {
            val item = samples.getJSONObject(i)
            val profile = item.optJSONObject("profile")?.put("privateField", "must-stay-local")
            val wire = phoneBackupReport { profile }
            val expected = item.getJSONObject("wire")
            assertEquals(expected.keys().asSequence().toSet(), wire.keys().asSequence().toSet())
            expected.keys().forEach { assertEquals(expected.get(it), wire.get(it)) }
            val now = Instant.parse("2027-01-02T00:00:00Z").toEpochMilli()
            val connection = JSONObject().put("role", "view")
            val input = item.getJSONObject("reply").put("privateField", "server-local")
            ComputerBackup.observe(connection, input, now)
            val saved = ComputerBackup.read(connection)
            if (item.optBoolean("invalid")) assertNull(saved) else {
                assertEquals(input.getString("target"), saved?.target)
                assertEquals(if (input.has("records")) input.getLong("records") else null, saved?.records)
                assertEquals(if (input.has("last")) Instant.parse(input.getString("last")).toEpochMilli() else null, saved?.last)
                assertEquals(input.optBoolean("problem"), saved?.problem)
                assertEquals(now, saved?.observed)
            }
            assertFalse(connection.toString().contains("server-local"))
            assertNull(ComputerBackup.read(connection.put("removed", true)))
            connection.remove("removed")
            ComputerBackup.observe(connection, null, 1235)
            assertNull(ComputerBackup.read(connection))
        }
        assertEquals("unknown", phoneBackupReport { error("unavailable") }.getString("mode"))
    }
}
