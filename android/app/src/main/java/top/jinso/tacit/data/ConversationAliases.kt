package top.jinso.tacit.data

import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONObject
import top.jinso.tacit.core.ParticipantAlias
import top.jinso.tacit.core.normalizeParticipantName

internal data class AliasChange(val recordId: String, val lineIndex: Int, val alias: ParticipantAlias) {
    companion object {
        fun read(body: JSONObject): AliasChange {
            val root = body.getString("record_id").also { require(aliasId.matches(it)) }
            val revision = body.getString("alias_revision").also { require(aliasId.matches(it)) }
            val participant = body.getString("participant").also { require(it.matches(Regex("[1-9][0-9]*"))) }
            val name = if (body.isNull("name")) null else body.getString("name").also {
                require(it.isNotEmpty() && normalizeParticipantName(it) == it)
            }
            val line = body.getInt("line_index").also { require(it >= 0) }
            return AliasChange(root, line, ParticipantAlias(participant, name, revision))
        }
    }
}

private val aliasId = Regex("[0-9A-HJKMNP-TV-Z]{26}")

internal data class AliasWrite(val scope: String, val recordId: String, val revisionId: String, val lineIndex: Int,
    val alias: ParticipantAlias, val expected: String?) {
    fun wire() = JSONObject().put("v", 1).put("record_id", recordId).put("revision_id", revisionId)
        .put("line_index", lineIndex).put("alias_revision", alias.revision)
        .put("expected_alias_revision", expected ?: JSONObject.NULL).put("name", alias.name.orEmpty())
}

/** All names, including clears, live in the encrypted Vault. A delivery stores only revisions. */
internal class ConversationAliases(private val db: SQLiteDatabase) {
    fun create() {
        db.execSQL("""CREATE TABLE IF NOT EXISTS conversation_participant_aliases(
            scope TEXT NOT NULL, participant TEXT NOT NULL, name TEXT, revision TEXT NOT NULL,
            local INTEGER NOT NULL, private_scope INTEGER NOT NULL, PRIMARY KEY(scope,participant))""")
        db.execSQL("""CREATE INDEX IF NOT EXISTS conversation_scene_roots
            ON records(json_extract(wire,'$.context.extra.conversation_scene_id'))
            WHERE source='android.audio' AND corrects IS NULL""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS conversation_alias_deliveries(
            hub TEXT NOT NULL, scope TEXT NOT NULL, participant TEXT NOT NULL,
            attempted TEXT NOT NULL, confirmed TEXT, PRIMARY KEY(hub,scope,participant))""")
    }

    fun scope(root: String, scene: String?) = if (scene == null) "root:$root" else "scene:$scene"

    fun roots(scope: String): List<String> {
        if (scope.startsWith("root:")) return listOf(scope.removePrefix("root:"))
        return db.rawQuery("""SELECT id FROM records WHERE source='android.audio' AND corrects IS NULL
            AND json_extract(wire,'$.context.extra.conversation_scene_id')=? ORDER BY id""",
            arrayOf(scope.removePrefix("scene:"))).use { c -> buildList { while (c.moveToNext()) add(c.getString(0)) } }
    }

    fun scopes(): Set<String> = db.rawQuery("SELECT DISTINCT scope FROM conversation_participant_aliases", emptyArray<String>())
        .use { c -> buildSet { while (c.moveToNext()) add(c.getString(0)) } }

    fun forScope(scope: String): Map<String, ParticipantAlias> = db.rawQuery(
        "SELECT participant,name,revision,private_scope FROM conversation_participant_aliases WHERE scope=? ORDER BY participant",
        arrayOf(scope),
    ).use { c -> buildMap {
        while (c.moveToNext()) put(c.getString(0), ParticipantAlias(c.getString(0), c.getString(1), c.getString(2), c.getInt(3) != 0))
    } }

    fun write(scope: String, alias: ParticipantAlias, local: Boolean) = db.execSQL(
        "INSERT OR REPLACE INTO conversation_participant_aliases VALUES(?,?,?,?,?,?)",
        arrayOf<Any?>(scope, alias.participant, alias.name, alias.revision, if (local) 1 else 0, if (alias.private) 1 else 0),
    )

    fun pending(hub: String): List<Triple<String, ParticipantAlias, String?>> = db.rawQuery("""
        SELECT a.scope,a.participant,a.name,a.revision,d.confirmed FROM conversation_participant_aliases a
        LEFT JOIN conversation_alias_deliveries d ON d.hub=? AND d.scope=a.scope AND d.participant=a.participant
        WHERE a.local=1 AND a.private_scope=0 AND (d.attempted IS NULL OR d.attempted<>a.revision)
        ORDER BY a.revision
    """, arrayOf(hub)).use { c -> buildList {
        while (c.moveToNext()) add(Triple(c.getString(0), ParticipantAlias(c.getString(1), c.getString(2), c.getString(3)), c.getString(4)))
    } }

    fun confirm(hub: String, scope: String, participant: String, attempted: String, confirmed: String?) = db.execSQL(
        "INSERT OR REPLACE INTO conversation_alias_deliveries VALUES(?,?,?,?,?)", arrayOf(hub, scope, participant, attempted, confirmed),
    )

    fun confirmed(hub: String, scope: String, alias: ParticipantAlias) = db.rawQuery(
        "SELECT 1 FROM conversation_alias_deliveries WHERE hub=? AND scope=? AND participant=? AND confirmed=?",
        arrayOf(hub, scope, alias.participant, alias.revision),
    ).use { it.moveToFirst() }

    fun remove(scope: String, participant: String) {
        val where = "scope=? AND participant=?"
        val args = arrayOf(scope, participant)
        db.delete("conversation_participant_aliases", where, args)
        db.delete("conversation_alias_deliveries", where, args)
    }
}
