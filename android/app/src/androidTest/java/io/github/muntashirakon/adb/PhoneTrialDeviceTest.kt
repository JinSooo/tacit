package io.github.muntashirakon.adb

import android.Manifest
import android.content.ComponentName
import android.content.pm.PackageManager
import android.os.Build
import androidx.test.platform.app.InstrumentationRegistry
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyStore
import java.security.SecureRandom
import java.util.UUID
import java.util.Vector
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.bouncycastle.tls.*
import org.bouncycastle.tls.crypto.impl.bc.BcTlsCrypto
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import top.jinso.tacit.audio.PairingReply
import top.jinso.tacit.audio.StopCallRecording
import top.jinso.tacit.audio.TrialIdentity
import top.jinso.tacit.audio.TrialTls

/** A loopback protocol peer, not Android's real debugging service. No shell,
 * microphone, application settings or network outside the emulator are used.
 */
class PhoneTrialDeviceTest {
    private val random = SecureRandom()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Suppress("DEPRECATION")
    @Test fun installedAppDoesNotInheritLegacyPhoneOrStoragePermissions() {
        val requested = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
            .requestedPermissions.orEmpty().toSet()
        assertTrue(Manifest.permission.RECORD_AUDIO in requested)
        assertFalse(Manifest.permission.READ_PHONE_STATE in requested)
        assertFalse(Manifest.permission.READ_CALL_LOG in requested)
        assertFalse(Manifest.permission.QUERY_ALL_PACKAGES in requested)
        assertFalse(Manifest.permission.PACKAGE_USAGE_STATS in requested)
        assertFalse(Manifest.permission.MANAGE_EXTERNAL_STORAGE in requested)
        assertFalse(Manifest.permission.READ_MEDIA_AUDIO in requested)
        assertFalse(Manifest.permission.READ_EXTERNAL_STORAGE in requested)
        assertFalse(Manifest.permission.WRITE_EXTERNAL_STORAGE in requested)
        assertFalse("android.permission.CAPTURE_AUDIO_OUTPUT" in requested)
        assertFalse(Manifest.permission.DUMP in requested)
    }

    @Suppress("DEPRECATION")
    @Test fun installedCallBridgeRestrictsBothDirectionsAndKeepsControlsPrivate() {
        val pm = context.packageManager
        val provider = checkNotNull(pm.resolveContentProvider("${context.packageName}.calltrial", 0))
        assertEquals(context.packageName, provider.packageName)
        assertEquals(Manifest.permission.DUMP, provider.readPermission)
        assertEquals(Manifest.permission.DUMP, provider.writePermission)
        assertFalse(provider.grantUriPermissions)
        for (control in listOf(PairingReply::class.java, StopCallRecording::class.java)) {
            assertFalse(pm.getReceiverInfo(ComponentName(context, control), 0).exported)
        }
    }

    @Test fun pairingRequiresCorrectCodeAndTheReopenedKeyCanAuthorizeOneFixedRequest() {
        assumeTrue(Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT >= 34)
        val aliases = List(2) { "test.local.trial." + UUID.randomUUID() }
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        try {
            val client = TrialIdentity.forPairing(aliases.first())
            val server = TrialIdentity.forPairing(aliases.last())
            assertNull(store.getKey(aliases.first(), null).encoded)
            val code = ByteArray(6) { (48 + random.nextInt(10)).toByte() }
            val wrong = code.copyOf().apply { this[0] = if (this[0].toInt() == 48) 49 else 48 }
            for (correct in listOf(false, true)) {
                exchange({ socket ->
                    val peer = Peer(server, client)
                    val tls = socket.secure(peer)
                    val auth = checkNotNull(PairingAuthCtx.createBob(code + peer.binding))
                    try {
                        val input = DataInputStream(tls.inputStream)
                        val out = DataOutputStream(tls.outputStream)
                        fun round(kind: Int, data: ByteArray): ByteArray {
                            assertEquals(1, input.readUnsignedByte())
                            assertEquals(kind, input.readUnsignedByte())
                            assertEquals(data.size, input.readInt())
                            val fromClient = ByteArray(data.size).also { input.readFully(it) }
                            out.write(byteArrayOf(1, kind.toByte()))
                            out.writeInt(data.size)
                            out.write(data)
                            out.flush()
                            return fromClient
                        }
                        check(auth.initCipher(round(0, auth.msg)))
                        val reply = ByteArray(8192).apply { this[0] = 1 }
                        val request = auth.decrypt(round(1, checkNotNull(auth.encrypt(reply))))
                        if (correct) {
                            assertNotNull(request)
                            assertEquals(0, request!![0].toInt())
                            assertTrue(String(request, Charsets.US_ASCII).contains(" Tacit\u0000"))
                        } else assertNull(request)
                    } finally { auth.destroy() }
                }) { port ->
                    val result = runCatching { LocalTrialLink().use { it.pair(port, if (correct) code else wrong, client) } }
                    if (correct) result.getOrThrow() else assertTrue(result.isFailure)
                }
            }
            code.fill(0)
            wrong.fill(0)

            val installed = context.applicationInfo.sourceDir
            val reopened = checkNotNull(TrialIdentity.load(aliases.first()))
            assertArrayEquals(client.certificate.encoded, reopened.certificate.encoded)
            var armed = 0
            exchange({ socket ->
                val input = socket.getInputStream()
                assertEquals(AdbProtocol.A_CNXN, input.packet().command)
                socket.getOutputStream().write(AdbProtocol.generateStls())
                assertEquals(AdbProtocol.A_STLS, input.packet().command)
                val tls = socket.secure(Peer(server, client))
                val out = tls.outputStream
                out.write(AdbProtocol.generateMessage(AdbProtocol.A_CNXN, 0x01000001, 4096, "device::\u0000".toByteArray()))
                val request = tls.inputStream.packet()
                assertEquals(AdbProtocol.A_OPEN, request.command)
                assertEquals(trialService(installed) + "\u0000", String(request.payload!!))
                out.write(AdbProtocol.generateReady(42, 1))
                for (part in listOf(byteArrayOf(3, 1, 0), byteArrayOf(0, 0, 0))) {
                    out.write(AdbProtocol.generateMessage(AdbProtocol.A_WRTE, 42, 1, part))
                    out.flush()
                    val ack = tls.inputStream.packet()
                    assertEquals(AdbProtocol.A_OKAY, ack.command)
                    assertEquals(1, ack.arg0)
                    assertEquals(42, ack.arg1)
                }
                out.write(AdbProtocol.generateClose(42, 1))
                out.flush()
            }) { port ->
                LocalTrialLink().use { it.runTrial(port, reopened, installed) { armed++; true } }
            }
            assertEquals(1, armed)
            // A non-TLS service cannot trigger a shell request.
            exchange({ socket ->
                socket.getInputStream().packet()
                socket.getOutputStream().write(AdbProtocol.generateConnect(Build.VERSION.SDK_INT))
            }) { port ->
                assertTrue(runCatching {
                    LocalTrialLink().use { it.runTrial(port, reopened, installed) { armed++; true } }
                }.isFailure)
            }
            assertEquals(1, armed)
        } finally { aliases.forEach { store.deleteEntry(it) } }
    }

    private fun exchange(serve: (Socket) -> Unit, useClient: (Int) -> Unit) {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { listener ->
            listener.soTimeout = 7000
            val task = FutureTask {
                listener.accept().use { socket -> socket.soTimeout = 7000; serve(socket) }
            }
            thread(name = "test-only-loopback") { task.run() }
            val result = runCatching { useClient(listener.localPort) }
            val reply = runCatching { task.get(10, TimeUnit.SECONDS) }
            result.exceptionOrNull()?.let { error ->
                reply.exceptionOrNull()?.let { error.addSuppressed(it) }
                throw error
            }
            reply.getOrThrow()
        }
    }

    private fun InputStream.packet() =
        AdbProtocol.Message.parse(this, AdbProtocol.getProtocolVersion(Build.VERSION.SDK_INT), 65536)

    private fun Socket.secure(peer: Peer) = TlsServerProtocol(getInputStream(), getOutputStream()).also { it.accept(peer) }

    private class Peer(private val server: TrialIdentity, private val client: TrialIdentity) :
        DefaultTlsServer(BcTlsCrypto(SecureRandom())) {
        lateinit var binding: ByteArray
        override fun getProtocolVersions() = arrayOf(ProtocolVersion.TLSv13)
        override fun getCertificateRequest() = CertificateRequest(byteArrayOf(),
            Vector<SignatureAndHashAlgorithm>().apply { add(SignatureAndHashAlgorithm.rsa_pss_rsae_sha256) }, null, null)
        override fun getCredentials() = TrialTls(server, false).authentication.getClientCredentials(certificateRequest)
        override fun notifyClientCertificate(certificate: Certificate) {
            assertArrayEquals(client.certificate.encoded, certificate.getCertificateAt(0).encoded)
        }
        override fun notifyHandshakeComplete() {
            super.notifyHandshakeComplete()
            binding = context.exportKeyingMaterial("adb-label\u0000", null, 64)
        }
    }
}
