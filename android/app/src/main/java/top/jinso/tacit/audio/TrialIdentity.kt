package top.jinso.tacit.audio

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.cert.X509Certificate
import java.util.Date
import javax.security.auth.x500.X500Principal

/** A distinct client for this installation. It cannot sign with the sync or audio keys. */
internal class TrialIdentity private constructor(
    val certificate: X509Certificate, private val key: PrivateKey,
) {
    fun tlsSignature(): Signature = Signature.getInstance("SHA256withRSA/PSS").apply { initSign(key) }

    companion object {
        private const val STORE = "AndroidKeyStore"
        // Keep existing authorized phone pairings across signed upgrades.
        private const val ALIAS = "tacit.debug.call.pairing.v1"
        private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

        fun load(alias: String = ALIAS): TrialIdentity? {
            val entry = store().getEntry(alias, null) as? KeyStore.PrivateKeyEntry ?: return null
            return TrialIdentity(entry.certificate as X509Certificate, entry.privateKey)
        }

        /** Only called by the human-initiated pairing flow. Reuse one identity on retries. */
        fun forPairing(alias: String = ALIAS): TrialIdentity {
            load(alias)?.let { return it }
            val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setKeySize(2048)
                .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PSS, KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setCertificateSubject(X500Principal("CN=Tacit"))
                .setCertificateSerialNumber(BigInteger.ONE)
                .setCertificateNotAfter(Date(System.currentTimeMillis() + 5L * 365 * 86400000))
                .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, STORE).apply {
                initialize(spec)
                generateKeyPair()
            }
            return checkNotNull(load(alias))
        }
    }
}
