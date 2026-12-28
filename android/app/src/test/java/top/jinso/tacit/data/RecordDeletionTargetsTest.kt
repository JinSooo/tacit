package top.jinso.tacit.data

import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.core.LINE_CORRECTION_KEY
import top.jinso.tacit.core.SPEAKER_CORRECTION_KEY

class RecordDeletionTargetsTest {
    @Test fun committedDeletionReachesReadersAndSyncEvenWhenCompactionFails() {
        val changes = MutableStateFlow(7L)
        val steps = mutableListOf<String>()
        publishDeletion(changes, notifySync = {
            steps += "sync at ${changes.value}"
            throw java.io.IOException("Fixture scheduler unavailable")
        }, withdraw = {
            steps += "withdraw at ${changes.value}"
        }, compact = {
            steps += "compact at ${changes.value}"
            throw java.io.IOException("Fixture disk full")
        })
        assertEquals(listOf("withdraw at 8", "sync at 8", "compact at 8"), steps)
        assertEquals(8L, changes.value)
        publishDeletion(changes, notifySync = null)
        assertEquals(9L, changes.value)
    }

    @Test fun collectsTransitiveCorrectionsWithOnePassOverManualRevisionLinks() {
        // Exercise the production SQL on host SQLite. SQLCipher itself requires Android.
        val script = """
            import json, sqlite3, sys, time
            db = sqlite3.connect(':memory:')
            db.executescript('''
                CREATE TABLE records(id TEXT PRIMARY KEY, source TEXT NOT NULL, ref TEXT, wire TEXT NOT NULL,
                                     corrects TEXT, UNIQUE(source, ref));
                CREATE INDEX corrections ON records(corrects);
            ''')
            roots = [f'recording-{n}' for n in range(2000)]
            db.executemany("INSERT INTO records VALUES (?, 'android.audio', NULL, '{}', NULL)", ((r,) for r in roots))
            db.executemany("INSERT INTO records VALUES (?, 'mac.wechat', NULL, '{}', NULL)",
                           ((f'unrelated-{n}',) for n in range(20000)))
            db.executemany("INSERT INTO records VALUES (?, 'manual.correction', NULL, ?, ?)", (
                (f'edit-{n}', '{}', root) for n, root in enumerate(roots)))
            def wire(expected):
                return json.dumps({'context': {'extra': {'$LINE_CORRECTION_KEY': {'expected_revision_id': expected}}}})
            db.executemany("INSERT INTO records VALUES (?, 'manual.correction', NULL, ?, ?)", (
                (f'line-{n}', wire(f'edit-{n}'), root) for n, root in enumerate(roots)))
            # A revision edge and a corrects edge can both reach the same row. UNION also terminates a cycle.
            db.execute("INSERT INTO records VALUES ('descendant', 'manual.correction', NULL, ?, 'line-0')", (wire('line-0'),))
            db.execute("UPDATE records SET wire=? WHERE id='edit-0'", (wire('descendant'),))
            db.execute("INSERT INTO records VALUES ('revision-only', 'manual.correction', NULL, ?, NULL)", (wire('line-1'),))
            db.execute("INSERT INTO records VALUES ('unrelated-revision', 'manual.correction', NULL, ?, NULL)", (wire('unrelated-1'),))
            # A speaker change depends on its expected revision the same way.
            speaker = json.dumps({'context': {'extra': {'$SPEAKER_CORRECTION_KEY': {'expected_revision_id': 'line-2'}}}})
            db.execute("INSERT INTO records VALUES ('speaker-only', 'manual.correction', NULL, ?, NULL)", (speaker,))
            keys = {'$.context.extra.$LINE_CORRECTION_KEY.expected_revision_id': '$LINE_CORRECTION_KEY',
                    '$.context.extra.$SPEAKER_CORRECTION_KEY.expected_revision_id': '$SPEAKER_CORRECTION_KEY'}
            evaluations = 0
            def counted_extract(wire, path):
                global evaluations
                evaluations += 1
                assert path in keys, path
                return json.loads(wire).get('context', {}).get('extra', {}).get(keys[path], {}).get('expected_revision_id')
            db.create_function('json_extract', 2, counted_extract)
            start = time.monotonic()
            rows = db.execute(sys.stdin.read(), (json.dumps(roots + ['missing']),)).fetchall()
            elapsed_ms = (time.monotonic() - start) * 1000
            expected = {(root, target) for n, root in enumerate(roots) for target in (root, f'edit-{n}', f'line-{n}')}
            expected |= {(roots[0], 'descendant'), (roots[1], 'revision-only'), (roots[2], 'speaker-only'), ('missing', 'missing')}
            assert set(rows) == expected and len(rows) == len(expected), 'deletion targets differ'
            print(f'{len(roots)} recordings, {len(rows)} targets, {evaluations} manual revision JSON evaluations, {elapsed_ms:.1f} ms')
            # Once per manual revision row, plus the speaker key where there is no sentence edit key.
            assert evaluations == 4004 + 2000, evaluations
        """.trimIndent()
        val sqlite = ProcessBuilder("python3", "-c", script).redirectErrorStream(true).start()
        sqlite.outputStream.bufferedWriter().use { it.write(RECORD_DELETION_TARGETS) }
        val output = sqlite.inputStream.bufferedReader().use { it.readText() }
        print(output)
        assertEquals(output, 0, sqlite.waitFor())
    }
}
