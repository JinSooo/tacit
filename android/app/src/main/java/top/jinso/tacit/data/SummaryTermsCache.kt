package top.jinso.tacit.data

import org.json.JSONArray
import top.jinso.tacit.summary.decodeSummaryKnownTerms
import top.jinso.tacit.summary.summaryKnownTermsHash

/** The caller serializes pairing, settings and replies with writes to the encrypted database. */
internal class SummaryTermsCache(
    private val active: () -> SyncDestination?,
    private val read: () -> List<String>,
    private val write: (List<String>) -> Unit,
) {
    fun terms(): List<String> = if (active() != null) read() else emptyList()

    fun requestHash(destination: SyncDestination): String? =
        if (active() == destination) summaryKnownTermsHash(read()) else null

    fun receive(destination: SyncDestination, value: JSONArray?) {
        if (value == null || active() != destination) return
        val terms = decodeSummaryKnownTerms(value) ?: return
        if (terms != read()) write(terms)
    }

    fun clear() {
        write(emptyList())
    }
}
