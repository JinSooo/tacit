package top.jinso.tacit.audio

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import androidx.annotation.RequiresApi
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

internal fun deviceAddress(address: InetAddress): Boolean =
    !address.isAnyLocalAddress && !address.isMulticastAddress && !address.isLoopbackAddress &&
        runCatching { NetworkInterface.getByInetAddress(address) != null }.getOrDefault(false)

/** Android publishes different ports for pairing and connections. Never connect
 * to the address in an advertisement, even when it looks like this device.
 */
@RequiresApi(34)
internal fun localDebugPort(context: Context, pairing: Boolean = false): Int? {
    val nsd = context.getSystemService(NsdManager::class.java)
    val executor = context.mainExecutor
    val found = CountDownLatch(1)
    val port = AtomicInteger()
    val callbacks = mutableListOf<NsdManager.ServiceInfoCallback>()
    var closed = false
    val discovery = object : NsdManager.DiscoveryListener {
        override fun onStartDiscoveryFailed(type: String, error: Int) = found.countDown()
        override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
        override fun onDiscoveryStarted(type: String) = Unit
        override fun onDiscoveryStopped(type: String) = Unit
        override fun onServiceLost(info: NsdServiceInfo) = Unit
        override fun onServiceFound(info: NsdServiceInfo) {
            val callback = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(error: Int) = Unit
                override fun onServiceInfoCallbackUnregistered() = Unit
                override fun onServiceLost() = Unit
                override fun onServiceUpdated(service: NsdServiceInfo) {
                    if (service.port in 1024..65535 && service.hostAddresses.any(::deviceAddress) &&
                        port.compareAndSet(0, service.port)) found.countDown()
                }
            }
            synchronized(callbacks) {
                if (closed || callbacks.size >= 16) return
                runCatching { nsd.registerServiceInfoCallback(info, executor, callback) }
                    .onSuccess { callbacks.add(callback) }
            }
        }
    }
    try {
        val service = if (pairing) "_adb-tls-pairing._tcp" else "_adb-tls-connect._tcp"
        nsd.discoverServices(service, NsdManager.PROTOCOL_DNS_SD, discovery)
        found.await(5, TimeUnit.SECONDS)
        return port.get().takeIf { it > 0 }
    } finally {
        runCatching { nsd.stopServiceDiscovery(discovery) }
        synchronized(callbacks) {
            closed = true
            callbacks.forEach { runCatching { nsd.unregisterServiceInfoCallback(it) } }
        }
    }
}
