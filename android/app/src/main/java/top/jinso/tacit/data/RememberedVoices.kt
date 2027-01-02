package top.jinso.tacit.data

import net.zetetic.database.sqlcipher.SQLiteDatabase
import top.jinso.tacit.audio.FamiliarVoice
import top.jinso.tacit.audio.PreparedVoice
import top.jinso.tacit.audio.VoiceEntry
import top.jinso.tacit.core.Ids
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Inside the SQLCipher vault, with no row in the sync or backup queues. The
 * reference is a History root, so removal does not depend on the PCM file. */
internal class RememberedVoices(private val db: SQLiteDatabase) {
    fun create() {
        db.execSQL("""CREATE TABLE IF NOT EXISTS remembered_voices(
            id TEXT PRIMARY KEY, root TEXT NOT NULL, participant TEXT NOT NULL, anchor INTEGER NOT NULL,
            name TEXT NOT NULL, vector BLOB NOT NULL, UNIQUE(root, participant))""")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS delete_remembered_voices AFTER DELETE ON records
            BEGIN DELETE FROM remembered_voices WHERE root=OLD.id; END""")
    }

    fun read(withVectors: Boolean): List<VoiceEntry> {
        val column = if (withVectors) "v.vector" else "NULL"
        return db.rawQuery("""SELECT v.id,v.root,v.participant,v.anchor,r.start,v.name,$column
            FROM remembered_voices v JOIN records r ON r.id=v.root
            WHERE r.source='android.audio' AND r.sensitivity='normal' AND r.corrects IS NULL
            ORDER BY r.start DESC,v.id DESC""", emptyArray<String>()).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    val vector = if (!withVectors) floatArrayOf() else {
                        val bytes = ByteBuffer.wrap(rows.getBlob(6)).order(ByteOrder.LITTLE_ENDIAN)
                        if (bytes.remaining() != 512 * 4) continue
                        FloatArray(512) { bytes.float }
                    }
                    add(VoiceEntry(rows.getString(0), rows.getString(1), rows.getString(2), rows.getInt(3),
                        rows.getLong(4), rows.getString(5), vector))
                }
            }
        }
    }

    fun remember(name: String, voice: PreparedVoice) {
        val source = voice.source
        val vector = requireNotNull(FamiliarVoice.unit(voice.vector))
        val bytes = ByteBuffer.allocate(vector.size * 4).order(ByteOrder.LITTLE_ENDIAN)
        vector.forEach { bytes.putFloat(it) }
        db.execSQL("""INSERT INTO remembered_voices(id,root,participant,anchor,name,vector) VALUES(?,?,?,?,?,?)""",
            arrayOf(Ids.next(), source.root, source.participant, source.anchor, name, bytes.array()))
    }

    /** Called within a vault transaction. A missing row makes a repeated
     * forget harmless, but a stale name must never target an edited sample. */
    fun edit(id: String, expected: String, replacement: String?) {
        val current = db.rawQuery("SELECT name FROM remembered_voices WHERE id=?", arrayOf(id)).use {
            if (it.moveToFirst()) it.getString(0) else null
        }
        if (current == null && replacement == null) return
        check(current == expected)
        if (replacement == null) db.execSQL("DELETE FROM remembered_voices WHERE id=?", arrayOf(id))
        else db.execSQL("UPDATE remembered_voices SET name=? WHERE id=?", arrayOf(replacement, id))
    }
}
