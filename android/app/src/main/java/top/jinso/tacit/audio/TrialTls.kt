package top.jinso.tacit.audio

import java.io.IOException
import java.io.OutputStream
import java.security.SecureRandom
import org.bouncycastle.tls.Certificate
import org.bouncycastle.tls.CertificateEntry
import org.bouncycastle.tls.CertificateRequest
import org.bouncycastle.tls.DefaultTlsClient
import org.bouncycastle.tls.ProtocolVersion
import org.bouncycastle.tls.SignatureAndHashAlgorithm
import org.bouncycastle.tls.TlsAuthentication
import org.bouncycastle.tls.TlsCredentialedSigner
import org.bouncycastle.tls.TlsServerCertificate
import org.bouncycastle.tls.crypto.TlsStreamSigner
import org.bouncycastle.tls.crypto.impl.bc.BcTlsCrypto

/** ADB uses a self-signed endpoint on the phone. During pairing, SPAKE2 binds the
 * OS-displayed code to this TLS session. Never install a process-wide trust manager.
 * The default BC signer expects extractable RSA keys. Stream the handshake to Keystore instead.
 */
internal class TrialTls(private val identity: TrialIdentity, private val pairing: Boolean) :
    DefaultTlsClient(BcTlsCrypto(SecureRandom())) {
    var binding: ByteArray? = null
        private set

    override fun getProtocolVersions() = arrayOf(ProtocolVersion.TLSv13)
    override fun notifyHandshakeComplete() {
        super.notifyHandshakeComplete()
        if (pairing) binding = context.exportKeyingMaterial("adb-label\u0000", null, 64)
    }

    override fun getAuthentication() = object : TlsAuthentication {
        override fun notifyServerCertificate(server: TlsServerCertificate) {
            if (server.certificate.isEmpty) throw IOException("Missing local certificate")
        }

        override fun getClientCredentials(request: CertificateRequest): TlsCredentialedSigner {
            val entry = CertificateEntry(crypto.createCertificate(identity.certificate.encoded), null)
            val chain = Certificate(request.certificateRequestContext, arrayOf(entry))
            return object : TlsCredentialedSigner {
                override fun getCertificate() = chain
                override fun getSignatureAndHashAlgorithm() = SignatureAndHashAlgorithm.rsa_pss_rsae_sha256
                override fun generateRawSignature(hash: ByteArray): ByteArray = throw IOException("TLS 1.3 only")
                override fun getStreamSigner() = object : TlsStreamSigner {
                    private val signature = identity.tlsSignature()
                    override fun getOutputStream() = object : OutputStream() {
                        override fun write(b: Int) = signature.update(b.toByte())
                        override fun write(b: ByteArray, off: Int, len: Int) = signature.update(b, off, len)
                    }
                    override fun getSignature(): ByteArray = signature.sign()
                }
            }
        }
    }
}
