// Tacit adapter for libadb-android-bc 3.2.0. Its packet codecs and pairing
// primitives are package-private. This adapter only connects to loopback.
// The general connection manager accepts arbitrary hosts/services, falls back
// to legacy auth and prints peer info. None are appropriate for this flow.
package io.github.muntashirakon.adb

import android.os.Build
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.interfaces.RSAPublicKey
import org.bouncycastle.tls.TlsClientProtocol
import top.jinso.tacit.audio.TrialIdentity
import top.jinso.tacit.audio.TrialTls

/** One connection to this phone, for pairing or launching an explicitly enabled session.
 * Pairing alone never starts the worker. No host or command from the UI.
 */
internal class LocalTrialLink : Closeable {
    private val socket = Socket()
    override fun close() = socket.close()

    private fun open(port: Int) {
        require(port in 1024..65535)
        socket.soTimeout = 7500
        socket.tcpNoDelay = true
        val self = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
        socket.connect(InetSocketAddress(self, port), 2000)
    }

    private fun secure(client: TrialTls) = TlsClientProtocol(socket.getInputStream(), socket.getOutputStream())
        .also { it.connect(client) }

    fun pair(port: Int, digits: ByteArray, identity: TrialIdentity) {
        require(digits.size == 6 && digits.all { it.toInt() in 48..57 })
        open(port)
        val client = TrialTls(identity, pairing = true)
        val tls = secure(client)
        val channel = checkNotNull(client.binding)
        val secret = digits + channel
        val auth = try { checkNotNull(PairingAuthCtx.createAlice(secret)) }
        finally { secret.fill(0); channel.fill(0) }
        try {
            val input = DataInputStream(tls.inputStream)
            val output = DataOutputStream(tls.outputStream)
            fun exchange(kind: Int, payload: ByteArray): ByteArray {
                output.writeByte(1)
                output.writeByte(kind)
                output.writeInt(payload.size)
                output.write(payload)
                output.flush()
                check(input.readUnsignedByte() == 1 && input.readUnsignedByte() == kind)
                val size = input.readInt()
                check(size == payload.size && size in 1..16384)
                return ByteArray(size).also { input.readFully(it) }
            }
            check(auth.initCipher(exchange(0, auth.msg)))
            val peer = ByteArray(8192)
            AndroidPubkey.encodeWithName(identity.certificate.publicKey as RSAPublicKey, "Tacit")
                .copyInto(peer, destinationOffset = 1)
            val reply = checkNotNull(auth.decrypt(exchange(1, checkNotNull(auth.encrypt(peer)))))
            // AOSP PeerInfoType: the client sends RSA_PUB_KEY (0), the phone returns DEVICE_GUID (1).
            try { check(reply.size == peer.size && reply[0].toInt() == 1) }
            finally { reply.fill(0) }
        } finally { auth.destroy() }
    }

    fun runTrial(port: Int, identity: TrialIdentity, installedApk: String, arm: () -> Boolean) {
        val service = trialService(installedApk)
        open(port)
        val api = Build.VERSION.SDK_INT
        fun InputStream.next() = AdbProtocol.Message.parse(this, AdbProtocol.getProtocolVersion(api), 65536)
        fun OutputStream.send(packet: ByteArray) { write(packet); flush() }
        socket.getOutputStream().send(AdbProtocol.generateConnect(api))
        check(socket.getInputStream().next().command == AdbProtocol.A_STLS)
        socket.getOutputStream().send(AdbProtocol.generateStls())
        val tls = secure(TrialTls(identity, pairing = false))
        val input = tls.inputStream
        val output = tls.outputStream
        check(input.next().command == AdbProtocol.A_CNXN)
        if (!arm()) return
        output.send(AdbProtocol.generateOpen(1, service))
        val ack = input.next()
        check(ack.command == AdbProtocol.A_OKAY && ack.arg0 != 0 && ack.arg1 == 1)
        // shell v2 must report a successful exit with no output. This only confirms
        // launch. Only the anonymous Binder pipe can report that preparation is ready.
        val exit = byteArrayOf(3, 1, 0, 0, 0, 0) // EXIT, little-endian size 1, status 0
        var received = 0
        while (received < exit.size) {
            val result = input.next()
            check(result.command == AdbProtocol.A_WRTE && result.arg0 == ack.arg0 && result.arg1 == 1)
            val bytes = checkNotNull(result.payload)
            check(bytes.isNotEmpty() && bytes.size <= exit.size - received)
            for (byte in bytes) check(byte == exit[received++])
            output.send(AdbProtocol.generateReady(1, ack.arg0))
        }
        val done = input.next()
        check(done.command == AdbProtocol.A_CLSE && done.arg0 == ack.arg0 && done.arg1 == 1)
    }
}

internal fun trialService(apk: String): String {
    require(Regex("/data/app/(?:[A-Za-z0-9_~+=.-]+/)?top[.]jinso[.]tacit-[A-Za-z0-9_~+=-]+/base[.]apk")
        .matches(apk) && !apk.contains("/../") && !apk.contains("/./"))
    // A non-interactive launcher. The session worker has no terminal, network listener
    // or general command interface. It must get a live recorder's authorization or exit.
    // Android gives legacy exec: a terminal even in raw mode. Closing it can
    // tear down the local worker before the app gets its first heartbeat.
    return "shell,v2,raw:CLASSPATH='$apk' app_process /system/bin " +
        "top.jinso.tacit.audio.CallTrialShell --call-session </dev/null >/dev/null 2>&1 &"
}
