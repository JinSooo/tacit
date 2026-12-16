package top.jinso.tacit.sync

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

/** Use the actual SQL and bound arguments on the host. OfflineSearchTest covers the encrypted Android store. */
class OriginalSearchTest {
    @Test fun oldAndNewRowsAreSearchableAndStaleWordsAreRemovedInTheSameTransaction() {
        val schema = JSONArray()
        OriginalSearch.create { schema.put(it) }
        val terms = listOf("风", "铃", "风铃", "蓝色风铃", "灯", "bell", "B", "BL", "🔔", "双\"引", "清单", "旧版", "撤销", "旁白")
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
            schema, queries = json.load(sys.stdin)
            db = sqlite3.connect(':memory:')
            db.execute('PRAGMA secure_delete=ON')
            db.execute('CREATE TABLE originals(owner TEXT,id TEXT,until INTEGER,data TEXT,PRIMARY KEY(owner,id))')
            def save(owner, id, title, body, source='manual.note', expired=False):
                db.execute('INSERT INTO originals VALUES(?,?,1,?)', (owner,id,json.dumps(dict(
                    title=title, body=body, source=source, bodyExpired=expired, previousLines={'0':'旁白'}))))
            def hits(phrase):
                return set(r[0] for r in db.execute(*queries[phrase]))
            save('home','old','蓝色风铃','Blue Bell 🔔 旧版')
            save('elsewhere','other','风铃','旧版')
            for sql in schema: db.execute(sql)
            save('home','new','灯','双"引号和风铃')
            save('home','expired','清单','撤销',expired=True)
            save('home','screen','清单','撤销','mac.screen')
            db.commit()
            assert hits('风')==hits('风铃')==hits('铃')=={'old','new'}
            assert hits('蓝色风铃')==hits('bell')==hits('BL')==hits('B')==hits('🔔')=={'old'}
            assert hits('灯')==hits('双"引')=={'new'}
            assert hits('清单')=={'expired','screen'} and hits('撤销')==hits('旁白')==set()
            db.execute("DELETE FROM originals WHERE owner='home' AND id='old'")
            assert hits('蓝色风铃')==set()
            db.rollback()
            assert hits('蓝色风铃')=={'old'}
            db.execute("DELETE FROM originals WHERE owner='home' AND id='old'")
            save('home','old','新标题','新文字')
            db.commit()
            assert hits('旧版')==hits('蓝色风铃')==set()
            assert not db.execute("SELECT 1 FROM original_terms WHERE term='蓝色风'").fetchone()
            db.execute("DELETE FROM originals WHERE owner='home'")
            assert hits('风铃')==hits('清单')==set()
            ids = [('%03d' % i) for i in range(110,-1,-1)]
            for id in ids: save('home',id,'蓝色风铃','')
            pages = [[r[0] for r in db.execute(*queries[key])] for key in ('风铃','061','011')]
            assert list(map(len,pages)) == [51,51,11], pages
            assert pages[0][:50]+pages[1][:50]+pages[2] == ids
        """.trimIndent()
        val sqlite = ProcessBuilder("python3", "-c", script).redirectErrorStream(true).start()
        sqlite.outputStream.bufferedWriter().use { it.write(JSONArray().put(schema).put(queries).toString()) }
        val output = sqlite.inputStream.bufferedReader().use { it.readText() }
        assertEquals(output, 0, sqlite.waitFor())
    }
}
