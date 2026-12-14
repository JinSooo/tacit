package top.jinso.tacit.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.runInterruptible
import java.net.HttpURLConnection
import java.net.URI
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit

internal suspend fun downloadFromSources(
    sources: List<String>,
    measure: suspend (String) -> Double? = ::measureDownloadSource,
    downloadAndVerify: suspend (String) -> Boolean,
): Boolean = coroutineScope {
    val unique = sources.distinct()
    val ranked = if (unique.size < 2) unique else {
        val probes = unique.map { source -> async { source to measure(source) } }
        probes.map { it.await() }
            .sortedByDescending { (_, speed) -> speed?.takeIf { it.isFinite() && it > 0 } ?: 0.0 }
            .map { it.first }
    }
    for (source in ranked) {
        ensureActive()
        if (downloadAndVerify(source)) return@coroutineScope true
    }
    false
}

private suspend fun measureDownloadSource(source: String): Double? = runInterruptible(Dispatchers.IO) {
    val started = System.nanoTime()
    val deadline = started + TimeUnit.SECONDS.toNanos(3)
    fun remainingMillis(): Int {
        val remaining = deadline - System.nanoTime()
        if (remaining <= 0 || Thread.currentThread().isInterrupted) throw SocketTimeoutException()
        return TimeUnit.NANOSECONDS.toMillis(remaining).toInt().coerceAtLeast(1)
    }

    val sampleSize = 256 * 1024
    try {
        val connection = openDownloadSource(source, range = "bytes=0-${sampleSize - 1}", timeout = {
            remainingMillis().let { it to it }
        }) ?: return@runInterruptible null
        try {
            connection.inputStream.use { input ->
                val buffer = ByteArray(32 * 1024)
                var remaining = sampleSize
                while (remaining > 0) {
                    remainingMillis()
                    val count = input.read(buffer, 0, minOf(remaining, buffer.size))
                    if (count < 0) return@runInterruptible null
                    remaining -= count
                }
            }
            remainingMillis()
            sampleSize.toDouble() / (System.nanoTime() - started).coerceAtLeast(1)
        } finally {
            connection.disconnect()
        }
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        null
    }
}

internal fun openDownloadSource(
    startUrl: String,
    range: String? = null,
    onConnection: (HttpURLConnection) -> Unit = {},
    timeout: () -> Pair<Int, Int> = { 20_000 to 60_000 },
): HttpURLConnection? {
    var current = startUrl
    repeat(6) {
        if (!UpdateManifest.isHttpsUrl(current)) return null
        val connection = URI(current).toURL().openConnection() as HttpURLConnection
        var keepOpen = false
        try {
            onConnection(connection)
            connection.useCaches = false
            connection.instanceFollowRedirects = false
            val (connect, read) = timeout()
            connection.connectTimeout = connect
            connection.readTimeout = read
            connection.setRequestProperty("User-Agent", "Tacit")
            if (range != null) {
                connection.setRequestProperty("Range", range)
                connection.setRequestProperty("Accept-Encoding", "identity")
            }
            val code = connection.responseCode
            if (code == 200 || (range != null && code == 206)) {
                keepOpen = true
                return connection
            }
            if (code !in setOf(301, 302, 303, 307, 308)) return null
            val location = connection.getHeaderField("Location")?.takeIf { it.isNotBlank() } ?: return null
            current = runCatching { URI(current).resolve(location).toString() }.getOrNull() ?: return null
        } finally {
            if (!keepOpen) connection.disconnect()
        }
    }
    return null
}
