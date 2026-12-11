package top.jinso.tacit.wechat

import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.data.migrateWeChatStorage

class WeChatStorageTest {
    @Test fun migratesLegacyRowsAndAllowsNewColumnsToRoundTrip() {
        val columns = mutableSetOf("id", "source", "wire")
        val migration = mutableListOf<String>()
        fun migrate() {
            migrateWeChatStorage(hasColumn = columns::contains) { sql ->
                migration += sql
                if (sql.startsWith("ALTER TABLE")) columns += sql.split(' ')[5]
            }
        }
        migrate()
        migrate()
        // Android's SQLite bindings and SQLCipher are device-only. Run the production migration
        // statements against real SQLite on the host; VaultTest covers the encrypted file on device.
        val check = """
            import sqlite3, sys
            db = sqlite3.connect(':memory:')
            db.executescript('''
                CREATE TABLE records(id TEXT PRIMARY KEY, source TEXT NOT NULL, wire TEXT NOT NULL);
                INSERT INTO records VALUES('old', 'android.audio', '{"body":"fixture before upgrade"}');
            ''')
            db.executescript(sys.stdin.read())
            assert db.execute("SELECT * FROM records WHERE id='old'").fetchone() == (
                'old', 'android.audio', '{"body":"fixture before upgrade"}', None, None)
            db.execute('INSERT INTO records VALUES(?, ?, ?, ?, ?)',
                       ('new', 'android.wechat', '{}', 'fixture chat', '{"sender":"fixture sender"}'))
            assert db.execute("SELECT chat, extra FROM records WHERE id='new'").fetchone() == (
                'fixture chat', '{"sender":"fixture sender"}')
            db.execute('INSERT INTO wechat_import_memory VALUES(1, ?)', ('{}',))
            db.execute('INSERT INTO wechat_import_batches VALUES(?)', ('fixture-key',))
            assert db.execute('SELECT data FROM wechat_import_memory').fetchone() == ('{}',)
            assert db.execute('SELECT ref FROM wechat_import_batches').fetchone() == ('fixture-key',)
        """.trimIndent()
        val sqlite = ProcessBuilder("python3", "-c", check).redirectErrorStream(true).start()
        sqlite.outputStream.bufferedWriter().use { it.write(migration.joinToString(";\n", postfix = ";")) }
        val output = sqlite.inputStream.bufferedReader().use { it.readText() }
        assertEquals(output, 0, sqlite.waitFor())
    }
}
