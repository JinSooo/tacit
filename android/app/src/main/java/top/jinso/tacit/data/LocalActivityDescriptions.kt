package top.jinso.tacit.data

import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray
import top.jinso.tacit.core.Secrets

internal data class LocalActivityDescription(val roots: Set<String>, val text: String)

/** A phone-only overlay in the encrypted Vault. It has no upload representation. */
internal class LocalActivityDescriptions(private val db: SQLiteDatabase) {
    fun create() {
        db.execSQL("CREATE TABLE IF NOT EXISTS local_activity_descriptions(roots TEXT PRIMARY KEY, description TEXT NOT NULL)")
    }

    fun read(): List<LocalActivityDescription> =
        db.rawQuery("SELECT roots,description FROM local_activity_descriptions", emptyArray<String>()).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    val roots = JSONArray(cursor.getString(0))
                    add(LocalActivityDescription((0 until roots.length()).map(roots::getString).toSet(), cursor.getString(1)))
                }
            }
        }

    fun save(roots: Set<String>, text: String) {
        val description = Secrets.redact(text.trim()).text
        require(description.isNotBlank())
        val members = JSONArray(roots.sorted()).toString()
        // Rewriting a grown activity supersedes the descriptions of its former members.
        db.execSQL(
            """DELETE FROM local_activity_descriptions WHERE NOT EXISTS (
                SELECT 1 FROM json_each(roots) AS old WHERE old.value NOT IN (SELECT value FROM json_each(?))
            )""",
            arrayOf(members),
        )
        db.execSQL("INSERT INTO local_activity_descriptions VALUES(?,?)", arrayOf(members, description))
    }

    fun removeFor(root: String) {
        db.execSQL(
            "DELETE FROM local_activity_descriptions WHERE EXISTS (SELECT 1 FROM json_each(roots) WHERE value=?)",
            arrayOf(root),
        )
    }
}
