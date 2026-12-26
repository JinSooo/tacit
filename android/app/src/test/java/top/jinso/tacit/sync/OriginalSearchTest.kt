package top.jinso.tacit.sync

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant

/** Use the actual SQL and bound arguments on the host. OfflineSearchTest covers the encrypted Android store. */
class OriginalSearchTest {
    @Test fun onlyCurrentVisibleFieldsContributeSearchTerms() {
        val note = TimelineOriginal("r", "manual.note", "清单", "正本", Instant.EPOCH,
            previousLines = mapOf(0 to "旁白"), previousSpeakers = mapOf(0 to "旧人"))
        assertEquals("清单\n正本  ", OriginalSearch.text(note))
        for (record in metadataOnlySources.map { note.copy(source = it) } + note.copy(bodyExpired = true))
            assertEquals("清单\n  ", OriginalSearch.text(record))
    }

    @Test fun oldAndNewRowsAreSearchableAndStaleWordsAreRemovedInTheSameTransaction() {
        val schema = JSONArray()
        OriginalSearch.create { schema.put(it) }
        val terms = listOf("风铃🔔", "风铃🔔和", "铃🔔和灯", "风", "铃", "风铃", "蓝色风铃", "灯", "bell", "B", "BL", "🔔", "双\"引", "清单", "旧版", "撤销", "旁白")
        val queries = JSONObject()
        for (term in terms) {
            val (sql, args) = OriginalSearch.query("home", term)
            queries.put(term, JSONArray().put(sql).put(JSONArray(args.toList())))
        }
        for (id in listOf("061","011")) {
            val (sql, args) = OriginalSearch.query("home", "风铃", OriginalCursor(1, id))
            queries.put(id, JSONArray().put(sql).put(JSONArray(args.toList())))
        }
        val script = """
            import json, sqlite3, sys
            schema, queries, insert, delete = json.load(sys.stdin)
            db = sqlite3.connect(':memory:')
            db.execute('PRAGMA secure_delete=ON')
            db.execute('CREATE TABLE originals(owner TEXT,id TEXT,until INTEGER,data TEXT,PRIMARY KEY(owner,id))')
            for sql in schema: db.execute(sql)
            def save(owner, id, title, body, source='manual.note', expired=False):
                text=title+chr(10)+('' if expired or source=='mac.screen' else body)+'  '
                r=db.execute('INSERT INTO originals VALUES(?,?,1,?)',(owner,id,text))
                db.execute(insert,(r.lastrowid,text))
            def remove(id=None):
                where="owner='home'" if id is None else "owner='home' AND id='old'"
                for row in db.execute("SELECT rowid,data FROM originals WHERE "+where).fetchall():
                    db.execute(delete,row)
                db.execute("DELETE FROM originals WHERE "+where)
            def hits(phrase):
                return set(r[0] for r in db.execute(*queries[phrase]))
            save('home','old','蓝色风铃','Blue Bell 🔔 旧版')
            save('elsewhere','other','风铃','旧版')
            save('home','new','灯','双"引号和风铃🔔和灯')
            save('home','expired','清单','撤销',expired=True)
            save('home','screen','清单','撤销','mac.screen')
            db.commit()
            assert hits('风')==hits('风铃')==hits('铃')=={'old','new'}
            assert hits('蓝色风铃')==hits('bell')==hits('BL')==hits('B')=={'old'}
            assert hits('🔔')=={'old','new'} and hits('风铃🔔')==hits('风铃🔔和')==hits('铃🔔和灯')=={'new'}
            assert hits('灯')==hits('双"引')=={'new'}
            assert hits('清单')=={'expired','screen'} and hits('撤销')==hits('旁白')==set()
            remove("old")
            assert hits('蓝色风铃')==set()
            db.rollback()
            assert hits('蓝色风铃')=={'old'}
            remove("old")
            save('home','old','新标题','新文字')
            db.commit()
            assert hits('旧版')==hits('蓝色风铃')==set()
            assert not db.execute("SELECT 1 FROM packed_terms WHERE term='蓝色风'").fetchone()
            remove()
            assert hits('风铃')==hits('清单')==set()
            ids = [('%03d' % i) for i in range(110,-1,-1)]
            for id in ids: save('home',id,'蓝色风铃','')
            pages = [[r[0] for r in db.execute(*queries[key])] for key in ('风铃','061','011')]
            assert list(map(len,pages)) == [51,51,11], pages
            assert pages[0][:50]+pages[1][:50]+pages[2] == ids
        """.trimIndent()
        val sqlite = ProcessBuilder("python3", "-c", script).redirectErrorStream(true).start()
        sqlite.outputStream.bufferedWriter().use { it.write(JSONArray().put(schema).put(queries)
            .put(OriginalSearch.edit(false, false)).put(OriginalSearch.edit(false, true)).toString()) }
        val output = sqlite.inputStream.bufferedReader().use { it.readText() }
        assertEquals(output, 0, sqlite.waitFor())
    }
}
