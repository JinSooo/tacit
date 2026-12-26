package top.jinso.tacit.sync

internal data class OriginalCursor(val until: Long, val id: String)

/** No copy of the text, positions, column numbers or token counts in the index.
 * The caller always checks the full phrase against the current, still-visible original. */
internal object OriginalSearch {
    fun create(exec: (String) -> Unit) {
        exec("CREATE VIRTUAL TABLE packed_fts USING fts5(text,content='',tokenize='trigram',detail=none,columnsize=0)")
        exec("CREATE VIRTUAL TABLE packed_terms USING fts5vocab(packed_fts,'instance')")
        exec("INSERT INTO packed_fts(packed_fts,rank) VALUES('secure-delete',1)")
    }

    // Keep the exact padding and exclusions used by the old INSERT and DELETE triggers.
    fun text(row: TimelineOriginal): String {
        val body = if (row.bodyExpired || row.source in metadataOnlySources) "" else row.body
        return row.title + "\n" + body + "  "
    }

    fun edit(legacy: Boolean, delete: Boolean): String {
        val table = if (legacy) "original_fts" else "packed_fts"
        return if (delete) "INSERT INTO $table($table,rowid,text) VALUES('delete',?,?)"
            else "INSERT INTO $table(rowid,text) VALUES(?,?)"
    }

    // Long positionless queries can return many non-contiguous matches. Buffer only ordered
    // keys, so verifying each 50 bodies does not repeat the full trigram intersection and sort.
    fun window(phrase: String) = if (phrase.length > 3) 40 * TIMELINE_ORIGINAL_BATCH else TIMELINE_ORIGINAL_BATCH

    fun query(owner: String, phrase: String, after: OriginalCursor? = null, legacy: Boolean = false): Pair<String, Array<String>> {
        val (candidates, args) = candidates(owner, phrase, if (legacy) "original" else "packed")
        val cursor = if (after != null) " AND (until,id)<(CAST(? AS INTEGER),?)" else ""
        val bind = if (after != null) args + arrayOf(after.until.toString(), after.id) else args
        return "$candidates$cursor ORDER BY until DESC,id DESC LIMIT ${window(phrase) + 1}" to bind
    }

    private fun candidates(owner: String, phrase: String, index: String): Pair<String, Array<String>> {
        val select = "SELECT id,until FROM originals WHERE owner=?"
        val count = phrase.codePointCount(0, phrase.length)
        if (count == 0 || '\u0000' in phrase) return select to arrayOf(owner)
        if (count >= 3) {
            if (index == "original") {
                val escaped = "\"" + phrase.replace("\"", "\"\"") + "\""
                return "$select AND rowid IN (SELECT rowid FROM original_fts WHERE original_fts MATCH ?)" to
                    arrayOf(owner, escaped)
            }
            // Positionless FTS accepts only individual trigrams. A bounded intersection is a
            // superset of exact hits, even for long pasted queries and supplementary characters.
            val grams = linkedSetOf<String>()
            val last = count - 3
            for (i in 0..minOf(last, 15)) {
                val start = phrase.offsetByCodePoints(0, if (last <= 15) i else (i * last.toLong() / 15).toInt())
                val gram = phrase.substring(start, phrase.offsetByCodePoints(start, 3))
                grams.add("\"" + gram.replace("\"", "\"\"") + "\"")
            }
            val table = "${index}_fts"
            return "$select AND rowid IN (SELECT rowid FROM $table WHERE $table MATCH ?)" to
                arrayOf(owner, grams.joinToString(" AND "))
        }
        val prefix = phrase.lowercase()
        val last = prefix.codePointBefore(prefix.length)
        if (last == Character.MAX_CODE_POINT) return select to arrayOf(owner)
        val next = if (last == 0xd7ff) 0xe000 else last + 1
        val upper = prefix.dropLast(Character.charCount(last)) + String(Character.toChars(next))
        return "$select AND rowid IN (SELECT doc FROM ${index}_terms WHERE term>=? AND term<?)" to arrayOf(owner, prefix, upper)
    }
}
