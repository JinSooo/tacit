package top.jinso.tacit.sync

internal data class OriginalCursor(val until: Long, val id: String)

/** The encrypted database holds the text once. This index only holds three-character search terms. */
internal object OriginalSearch {
    private fun text(row: String): String {
        val data = "${row}data"
        val metadata = metadataOnlySources.joinToString(",") { "'$it'" }
        // Pad field endings so one- and two-character searches also find the last word.
        return "json_extract($data,'$.title') || char(10) || CASE WHEN json_extract($data,'$.bodyExpired') " +
            "OR json_extract($data,'$.source') IN ($metadata) THEN '' ELSE json_extract($data,'$.body') END || '  '"
    }

    /** Always run in one transaction, including the initial fill from an existing installation. */
    fun create(exec: (String) -> Unit) {
        exec("CREATE VIRTUAL TABLE original_fts USING fts5(text,content='',tokenize='trigram')")
        exec("CREATE VIRTUAL TABLE original_terms USING fts5vocab(original_fts,'instance')")
        exec("INSERT INTO original_fts(original_fts,rank) VALUES('secure-delete',1)")
        exec("""CREATE TRIGGER original_insert AFTER INSERT ON originals BEGIN
            INSERT INTO original_fts(rowid,text) VALUES(new.rowid,${text("new.")});
        END""")
        exec("""CREATE TRIGGER original_delete AFTER DELETE ON originals BEGIN
            INSERT INTO original_fts(original_fts,rowid,text) VALUES('delete',old.rowid,${text("old.")});
        END""")
        exec("INSERT INTO original_fts(rowid,text) SELECT rowid,${text("")} FROM originals")
    }

    /** Always recheck the full phrase in the current, visible version after this candidate lookup. */
    fun query(owner: String, phrase: String, after: OriginalCursor? = null): Pair<String, Array<String>> {
        val (candidates, args) = candidates(owner, phrase)
        val cursor = if (after != null) " AND (until,id)<(CAST(? AS INTEGER),?)" else ""
        val bind = if (after != null) args + arrayOf(after.until.toString(), after.id) else args
        return "$candidates$cursor ORDER BY until DESC,id DESC LIMIT ${TIMELINE_ORIGINAL_BATCH + 1}" to bind
    }

    private fun candidates(owner: String, phrase: String): Pair<String, Array<String>> {
        val select = "SELECT id,until FROM originals WHERE owner=?"
        val count = phrase.codePointCount(0, phrase.length)
        if (count == 0 || '\u0000' in phrase) return select to arrayOf(owner)
        if (count >= 3) {
            val escaped = "\"" + phrase.replace("\"", "\"\"") + "\""
            return "$select AND rowid IN (SELECT rowid FROM original_fts WHERE original_fts MATCH ?)" to arrayOf(owner, escaped)
        }
        val prefix = phrase.lowercase()
        val last = prefix.codePointBefore(prefix.length)
        if (last == Character.MAX_CODE_POINT) return select to arrayOf(owner)
        val next = if (last == 0xd7ff) 0xe000 else last + 1
        val upper = prefix.dropLast(Character.charCount(last)) + String(Character.toChars(next))
        return "$select AND rowid IN (SELECT doc FROM original_terms WHERE term>=? AND term<?)" to arrayOf(owner, prefix, upper)
    }
}
