package top.jinso.tacit.data

import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.backup.ArchiveState
import top.jinso.tacit.backup.ArchiveSelection
import top.jinso.tacit.backup.DriveArchivePlan
import top.jinso.tacit.backup.PhoneLineCatalog
import top.jinso.tacit.backup.SealedPhoneLines

/** Called under Vault's monitor. The daily file, S3/WebDAV and the archive
 * have separate transaction boundaries, provisional rows and read grants. */
internal class DriveArchiveStore(private val db: SQLiteDatabase) {
    init {
        db.execSQL("""CREATE TABLE IF NOT EXISTS phone_drive_archive(
            slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL, data TEXT NOT NULL)""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS phone_archive_seen(
            namespace TEXT PRIMARY KEY, revision INTEGER NOT NULL, digest TEXT NOT NULL)""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS phone_archive_imports(
            namespace TEXT PRIMARY KEY, binding TEXT NOT NULL)""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS phone_archive_lines(
            root TEXT NOT NULL, pending INTEGER NOT NULL, point TEXT NOT NULL, data BLOB NOT NULL,
            PRIMARY KEY(root,pending))""")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS delete_archive_lines AFTER DELETE ON records
            BEGIN DELETE FROM phone_archive_lines WHERE root=OLD.id; END""")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS correct_archive_lines AFTER INSERT ON records WHEN NEW.corrects IS NOT NULL
            BEGIN DELETE FROM phone_archive_lines WHERE root=NEW.corrects; END""")
        discardStaged()
    }

    fun read(owner: String): DriveArchivePlan = db.rawQuery(
        "SELECT data FROM phone_drive_archive WHERE slot=1 AND owner=?", arrayOf(owner),
    ).use { if (it.moveToFirst()) DriveArchivePlan.read(JSONObject(it.getString(0))) else DriveArchivePlan() }

    fun save(owner: String, plan: DriveArchivePlan) {
        db.execSQL("INSERT OR REPLACE INTO phone_drive_archive VALUES(1,?,?)", arrayOf(owner, plan.json().toString()))
    }

    // A downloaded directory cannot prove whether an unseen newer copy
    // exists. It *can* prove that it is older than one we already saw.
    fun observe(namespace: String, selection: ArchiveSelection) {
        db.rawQuery("SELECT revision,digest FROM phone_archive_seen WHERE namespace=?", arrayOf(namespace)).use {
            if (it.moveToFirst()) {
                if (!selection.accepts(it.getLong(0), it.getString(1))) throw PhoneArchiveChanged()
                if (it.getLong(0) == selection.revision) return
            }
        }
        db.execSQL("INSERT OR REPLACE INTO phone_archive_seen VALUES(?,?,?)",
            arrayOf<Any>(namespace, selection.revision, selection.digest))
    }

    fun rememberImport(namespace: String, binding: String) {
        check(db.inTransaction())
        db.execSQL("INSERT OR REPLACE INTO phone_archive_imports VALUES(?,?)", arrayOf(namespace, binding))
    }

    fun matchesImport(namespace: String, binding: String) =
        db.rawQuery("SELECT 1 FROM phone_archive_imports WHERE namespace=? AND binding=?", arrayOf(namespace, binding))
            .use { it.moveToFirst() }

    // A stop or a lost pairing affects read access immediately, never
    // deleting anything in the directory. Discard the pin only with the key.
    fun revoke(forget: Boolean) {
        if (forget) {
            db.delete("phone_archive_lines", null, null)
            db.delete("phone_drive_archive", null, null)
        } else {
            db.execSQL("UPDATE phone_drive_archive SET data=json_set(data,'$.state',?) WHERE slot=1",
                arrayOf(ArchiveState.STOPPED.name))
        }
    }

    fun withdraw() {
        db.execSQL("""UPDATE phone_drive_archive SET data=json_set(data,'$.state',?,'$.attempted',0)
            WHERE slot=1 AND json_extract(data,'$.state') NOT IN (?,?)""",
            arrayOf(ArchiveState.CHANGED.name, ArchiveState.STOPPED.name, ArchiveState.ACCESS.name))
    }

    fun line(root: String): SealedPhoneLines? =
        db.rawQuery("SELECT point,data FROM phone_archive_lines WHERE root=? AND pending=0", arrayOf(root)).use {
            if (it.moveToFirst()) SealedPhoneLines(root, it.getString(0), it.getBlob(1)) else null
        }

    fun discardStaged() {
        db.execSQL("DELETE FROM phone_archive_lines WHERE pending=1")
    }

    fun stage(rows: List<SealedPhoneLines>) {
        for (row in rows) db.execSQL("INSERT INTO phone_archive_lines(root,pending,point,data) VALUES(?,1,?,?)",
            arrayOf(row.root, row.point, row.data))
    }

    fun commit(catalog: PhoneLineCatalog, receipt: String) {
        check(db.delete("phone_backup_pending", "id=?", arrayOf(receipt)) == 1)
        // Omitted, expired clips stay pinned to older points. If the very
        // same point was republished, only this run's positions may name it.
        db.execSQL("""DELETE FROM phone_archive_lines WHERE pending=0 AND
            (point=? OR point NOT IN (SELECT value FROM json_each(?)))""",
            arrayOf(catalog.points.first(), JSONArray(catalog.points).toString()))
        db.execSQL("UPDATE OR REPLACE phone_archive_lines SET pending=0 WHERE pending=1")
    }
}
