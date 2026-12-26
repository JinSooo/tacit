package top.jinso.tacit.audio

import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Only the audio store can open this envelope, after GCM authentication under the codec's binding.
 * The inner header is encrypted too. The segment protocol committed to the original v2 ciphertext,
 * so a change of storage format must preserve its identity even across a downgrade.
 */
internal object PackedPcm {
    const val FLAC = 4
    const val ARCHIVE = 5
    val versions = FLAC..ARCHIVE
    private const val IV = 12
    private const val HASH = 32
    private const val HEADER = IV + HASH + HASH
    const val MAX_PCM = SAMPLE_RATE * 31 * 2

    private val loadFailure by lazy {
        try { System.loadLibrary("tacit_flac"); null } catch (error: LinkageError) { error }
    }
    private external fun encode(pcm: ByteArray): ByteArray?
    private external fun decode(stream: ByteArray): ByteArray?
    private external fun archive(input: ByteArray, limitBytes: Int, reading: Boolean): ByteArray?

    private fun digest(data: ByteArray) = MessageDigest.getInstance("SHA-256").digest(data)

    fun binding(version: Int, name: String) = when (version) {
        FLAC -> "pcm-flac-v1/$name"
        ARCHIVE -> "pcm-lattice-v1/$name"
        else -> throw CorruptAudioFile()
    }

    private fun envelope(pcm: ByteArray, v2: ByteArray, stream: ByteArray): ByteArray {
        require(v2.size == pcm.size + AUDIO_SEAL_BYTES && v2[0].toInt() == 2)
        return ByteArray(HEADER + stream.size).also {
            v2.copyInto(it, 0, 1, 1 + IV)
            digest(v2).copyInto(it, IV)
            digest(pcm).copyInto(it, IV + HASH)
            stream.copyInto(it, HEADER)
        }
    }

    // v2 is always a freshly sealed raw recording or the exact v2 file being converted.
    fun pack(pcm: ByteArray, v2: ByteArray): ByteArray? {
        if (pcm.size !in 4096..MAX_PCM || pcm.size % 2 != 0 || loadFailure != null) return null
        val stream = try { encode(pcm) } catch (_: LinkageError) { null } ?: return null
        try {
            if (stream.size + HEADER >= pcm.size) return null
            val check = try { decode(stream) } catch (_: LinkageError) { null } ?: return null
            try { if (!pcm.contentEquals(check)) return null } finally { check.fill(0) }
            return envelope(pcm, v2, stream)
        } finally { stream.fill(0) }
    }

    /** Charging pass only. Keep fast FLAC unless we can free at least one 4 KiB block.
     * A live v4 file already carries the original v2 identity. Never manufacture a new one.
     * AudioFileFormats.rewrite reopens the sealed candidate and compares all samples before publish.
     */
    fun smallerArchive(pcm: ByteArray, flac: ByteArray?, raw: ByteArray?): ByteArray? {
        if (pcm.size !in 4096..MAX_PCM || pcm.size % 2 != 0 || loadFailure != null) return null
        val current = (flac?.size ?: pcm.size) + AUDIO_SEAL_BYTES
        val limit = (current - 1) / 4096 * 4096 - AUDIO_SEAL_BYTES - HEADER
        if (limit <= 0) return null
        val stream = try { archive(pcm, limit, false) } catch (_: LinkageError) { null } ?: return null
        try {
            if (flac == null) return envelope(pcm, checkNotNull(raw), stream)
            return ByteArray(HEADER + stream.size).also {
                flac.copyInto(it, 0, 0, HEADER)
                stream.copyInto(it, HEADER)
            }
        } finally { stream.fill(0) }
    }

    private fun checkSize(payload: ByteArray) {
        if (payload.size !in (HEADER + 9) until MAX_PCM) throw CorruptAudioFile()
    }

    fun originalDigest(payload: ByteArray): ByteArray {
        checkSize(payload)
        return payload.copyOfRange(IV, IV + HASH)
    }

    fun unpack(version: Int, payload: ByteArray): ByteArray {
        checkSize(payload)
        loadFailure?.let { throw AudioProcessingUnavailable(it) }
        val stream = payload.copyOfRange(HEADER, payload.size)
        val pcm = try {
            when (version) {
                FLAC -> decode(stream)
                ARCHIVE -> archive(stream, 0, true)
                else -> null
            } ?: throw CorruptAudioFile()
        } catch (error: LinkageError) { throw AudioProcessingUnavailable(error) }
        finally { stream.fill(0) }
        if (pcm.size <= payload.size || !digest(pcm).contentEquals(payload.copyOfRange(IV + HASH, HEADER))) {
            pcm.fill(0)
            throw CorruptAudioFile()
        }
        return pcm
    }

    /**
     * Reconstruct only the single immutable v2 message the authenticated envelope came from.
     * Never take caller-supplied PCM here. The key and name are those that authenticated the
     * envelope, the PCM hash is checked before reconstruction, and the entire original ciphertext
     * must match its commitment before it can leave this function. Edits always go through a fresh seal.
     */
    fun restoreOriginal(version: Int, payload: ByteArray, key: SecretKey, name: String): ByteArray {
        val original = originalDigest(payload)
        val pcm = unpack(version, payload)
        try {
            val iv = payload.copyOfRange(0, IV)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
            cipher.updateAAD(name.encodeToByteArray())
            val raw = byteArrayOf(2) + iv + cipher.doFinal(pcm)
            if (!digest(raw).contentEquals(original)) throw CorruptAudioFile()
            return raw
        } finally { pcm.fill(0) }
    }
}
