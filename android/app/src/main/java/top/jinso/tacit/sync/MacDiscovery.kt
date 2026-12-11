package top.jinso.tacit.sync

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.net.InetAddress
import java.net.URI
import kotlin.coroutines.resume

internal class MacDiscovery(private val context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)

    suspend fun find(
        hubId: String, last: String?, invited: List<String>, manual: String?,
        remainingMillis: () -> Int = { Int.MAX_VALUE },
        cancellableProbes: Boolean = false,
    ): String {
        val checked = mutableSetOf<String>()
        var exhausted = false
        suspend fun probe(origin: String, timeout: Int): Boolean {
            if (!cancellableProbes) return matchesHub(origin, hubId, timeout)
            return awaitBlockingHttp {
                val remaining = minOf(timeout, remainingMillis())
                remaining > 0 && matchesHub(origin, hubId, remaining)
            }
        }
        suspend fun valid(origin: String): Boolean {
            val remaining = remainingMillis()
            // A probe shorter than usual proves nothing about the address (2026-11-24 review).
            if (remaining < PROBE_MILLIS) { exhausted = true; if (remaining <= 0) return false }
            return checked.add(origin) && probe(origin, minOf(PROBE_MILLIS, remaining))
        }
        // Order stays as in contracts 6.3 (last → invitation → Bonjour → hand-entered), but the known addresses are
        // probed at once: one by one, a few unreachable VPN or container addresses ate the whole budget (2026-11-24).
        val known = (listOfNotNull(last) + invited + listOfNotNull(manual)).distinct()
        if (remainingMillis() < PROBE_MILLIS) exhausted = true
        val probe = minOf(PROBE_MILLIS, remainingMillis())
        if (probe > 0) {
            checked += known
            firstReachable(known, probe, ::probe)?.let { return it }
        }
        if (remainingMillis() < BONJOUR_MILLIS) exhausted = true
        discover(hubId, minOf(BONJOUR_MILLIS.toInt(), remainingMillis()).toLong(), ::valid)?.let { return it }
        val active = connectivity.activeNetwork
        val capabilities = connectivity.getNetworkCapabilities(active)
        val links = connectivity.getLinkProperties(active)?.linkAddresses.orEmpty()
        val cellularOnly = capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true &&
            listOf(NetworkCapabilities.TRANSPORT_WIFI, NetworkCapabilities.TRANSPORT_ETHERNET,
                NetworkCapabilities.TRANSPORT_VPN).none(capabilities::hasTransport)
        val numericAddresses = invited.mapNotNull {
            val host = URI(it).host
            if (host.matches(Regex("[0-9.]+")) || host.startsWith("[")) {
                runCatching { InetAddress.getByName(host) }.getOrNull()
            } else null
        }.filter { it.isSiteLocalAddress || it.isLinkLocalAddress }
        val differentSubnet = links.isNotEmpty() && numericAddresses.isNotEmpty() && numericAddresses.all { remote ->
            val sameFamily = links.filter { it.address.address.size == remote.address.size }
            sameFamily.isNotEmpty() && sameFamily.none { local ->
                val own = local.address.address
                val other = remote.address
                (0 until local.prefixLength).all { bit ->
                    val mask = 0x80 shr (bit % 8)
                    (own[bit / 8].toInt() and mask) == (other[bit / 8].toInt() and mask)
                }
            }
        }
        throw MacUnavailable(manual == null && (cellularOnly || differentSubnet), incomplete = exhausted)
    }

    private suspend fun discover(hubId: String, timeout: Long, valid: suspend (String) -> Boolean): String? {
        if (timeout <= 0) return null
        val services = Channel<NsdServiceInfo>(Channel.UNLIMITED)
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) { services.close() }
            override fun onStartDiscoveryFailed(type: String, errorCode: Int) { services.close() }
            override fun onStopDiscoveryFailed(type: String, errorCode: Int) { services.close() }
            override fun onServiceFound(info: NsdServiceInfo) { services.trySend(info) }
            override fun onServiceLost(info: NsdServiceInfo) {}
        }
        if (runCatching { nsd.discoverServices("_tacit._tcp.", NsdManager.PROTOCOL_DNS_SD, listener) }.isFailure) return null
        try {
            return withTimeoutOrNull(timeout) {
                for (found in services) {
                    val resolved = withTimeoutOrNull(1_500) { resolve(found) } ?: continue
                    if (resolved.attributes["hub"]?.toString(Charsets.UTF_8) != hubId) continue
                    val origin = origins(resolved).firstOrNull { valid(it) }
                    if (origin != null) return@withTimeoutOrNull origin
                }
                null
            }
        } finally {
            runCatching { nsd.stopServiceDiscovery(listener) }
            services.cancel()
        }
    }

    @Suppress("DEPRECATION")
    private suspend fun resolve(service: NsdServiceInfo): NsdServiceInfo? = suspendCancellableCoroutine { continuation ->
        val listener = object : NsdManager.ResolveListener {
            override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) { continuation.resume(null) }
            override fun onServiceResolved(info: NsdServiceInfo) { continuation.resume(info) }
        }
        try { nsd.resolveService(service, listener) }
        catch (_: RuntimeException) { continuation.resume(null) }
    }

    @Suppress("DEPRECATION")
    private fun origins(info: NsdServiceInfo): List<String> {
        if (info.port !in 1..65535) return emptyList()
        val addresses = if (Build.VERSION.SDK_INT >= 34) info.hostAddresses else listOfNotNull(info.host)
        return addresses.mapNotNull { address ->
            val host = address.hostAddress ?: return@mapNotNull null
            val authority = if (':' in host) "[$host]" else host
            runCatching { macOrigin("http://$authority:${info.port}") }.getOrNull()
        }
    }
}

internal const val PROBE_MILLIS = 2_000
internal const val BONJOUR_MILLIS = 5_000L

/** Probes every candidate at once and returns the first one, in the given order of preference, that answers. */
internal suspend fun firstReachable(candidates: List<String>, timeout: Int, probe: suspend (String, Int) -> Boolean): String? =
    coroutineScope {
        val results = candidates.map { origin -> async(Dispatchers.IO) { probe(origin, timeout) } }.awaitAll()
        candidates.zip(results).firstOrNull { it.second }?.first
    }
