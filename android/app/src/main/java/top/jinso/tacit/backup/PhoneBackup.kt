package top.jinso.tacit.backup

import java.io.ByteArrayInputStream
import java.io.Closeable
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.SequenceInputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject

private const val PREFIX = "TACIT_PHONE_V1_SECRET="
private const val BLOCK = 1024 * 1024
private const val INDEX = 16 * 1024 * 1024
private val random = SecureRandom()
private val identifier = Regex("[0-9a-f]{64}")

internal fun newPhoneBackupKey(): String {
    val bytes = ByteArray(32).also(random::nextBytes)
    return try { PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes) } finally { bytes.fill(0) }
}

private fun decodeKey(text: String): ByteArray {
    val value = text.trim()
    cloudCheck(value.startsWith(PREFIX) && value.length == PREFIX.length + 43)
    val bytes = try { Base64.getUrlDecoder().decode(value.removePrefix(PREFIX)) }
    catch (_: Exception) { throw CloudFailure(CloudIssue.INVALID) }
    cloudCheck(bytes.size == 32 && PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes) == value)
    return bytes
}

internal data class PhoneScope(val privateText: Boolean, val audio: Boolean) {
    companion object {
        val All = PhoneScope(privateText = true, audio = true)
    }
}
internal data class PhonePoint(val id: String, val time: Long, val clips: Int, val scope: PhoneScope)
internal class PhoneClip(val start: Long, val pcm: () -> ByteArray)
private class Catalog(val raw: RemoteBytes, val epoch: String, val points: JSONArray)

private fun JSONArray.rows() = (0 until length()).map { getJSONObject(it) }
internal fun JSONObject.point() = PhonePoint(getString("id").also { cloudCheck(identifier.matches(it)) },
    getLong("time"), getInt("clips"), PhoneScope(getBoolean("private"), getBoolean("audio")))

// Each phone has a separate namespace. Content IDs are keyed, never plain hashes
// of speech. Device-local Keystore keys, pairing state and accounts stay outside it.
internal class PhoneBackup(
    private val storage: PhoneStorage?, secret: String, private val active: () -> Unit = {},
    private val onEmptyCatalog: () -> Unit = {},
) : Closeable {
    // The initial estimate has no credentials or network transport.
    private val remote: PhoneStorage get() = storage ?: throw CloudFailure(CloudIssue.LOCAL)
    var uploaded = 0L
        private set
    private val root = decodeKey(secret)
    private val prefix = "tacit-phone-v1-" + hmac(root, "namespace").hexText().take(32) + "-"
    private val key = hmac(root, "tacit-phone-backup/v1/aes")
    private val head = prefix + "index"
    val cleanupName = prefix + "cleanup"
    override fun close() { root.fill(0); key.fill(0) }

    private fun seal(name: String, plain: ByteArray): ByteArray {
        val nonce = ByteArray(12).also(random::nextBytes)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        c.updateAAD(name.toByteArray())
        return nonce + c.doFinal(plain)
    }

    private fun unlock(name: String, bytes: ByteArray): ByteArray {
        cloudCheck(bytes.size >= 28)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        try {
            c.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, bytes, 0, 12))
            c.updateAAD(name.toByteArray())
            return c.doFinal(bytes, 12, bytes.size - 12)
        } catch (_: java.security.GeneralSecurityException) { throw CloudFailure(CloudIssue.INVALID) }
    }

    private fun readCatalog(): Catalog? {
        active()
        val raw = remote.read(head, INDEX + 28) ?: return null
        val plain = unlock(head, raw.bytes)
        val data = try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        cloudCheck(data.getInt("v") == 1)
        return catalog(raw, data.getString("epoch"), data.getJSONArray("points"))
    }

    private fun catalog(raw: RemoteBytes, epoch: String, points: JSONArray): Catalog {
        // Only use a verified index. A network failure alone says nothing about recoverability.
        if (points.length() == 0) onEmptyCatalog()
        return Catalog(raw, epoch, points)
    }

    private fun checkCatalog(prior: Catalog?) {
        active()
        val current = remote.read(head, INDEX + 28)
        cloudCheck(if (prior == null) current == null else current?.bytes?.contentEquals(prior.raw.bytes) == true &&
            current.tag == prior.raw.tag && current.version == prior.raw.version, CloudIssue.CHANGED)
    }

    private fun publish(prior: Catalog?, epoch: String, points: JSONArray): Catalog {
        active()
        val data = JSONObject().put("v", 1).put("epoch", epoch).put("points", points).toString().toByteArray()
        cloudCheck(data.size <= INDEX, CloudIssue.FULL)
        val bytes = try { seal(head, data) } finally { data.fill(0) }
        // Some WebDAV servers do not return strong ETags. Recheck the exact previous object as well.
        checkCatalog(prior)
        active()
        remote.put(head, bytes, prior?.raw?.tag, prior == null)
        uploaded += bytes.size
        val stored = remote.read(head, bytes.size)
        cloudCheck(stored?.bytes?.contentEquals(bytes) == true, CloudIssue.CHANGED)
        return catalog(stored!!, epoch, points)
    }

    private fun blockId(kind: String, plain: ByteArray) = hmac(root, kind + "/" + sha256(plain).hexText()).hexText()
    private fun blockName(kind: String, id: String): String {
        cloudCheck(identifier.matches(id))
        return prefix + kind + "-" + id
    }

    private fun saveBlock(kind: String, plain: ByteArray, tags: Map<String, String>): JSONObject {
        active()
        val id = blockId(kind, plain)
        val name = blockName(kind, id)
        val ref = JSONObject().put("id", id)
        val oldTag = tags[id]
        if (oldTag != null && remote.read(name, 0, true)?.tag == oldTag) return ref.put("tag", oldTag)
        val old = remote.read(name, plain.size + 28)
        if (old != null) {
            val match = try {
                val opened = unlock(name, old.bytes)
                try { opened.contentEquals(plain) } finally { opened.fill(0) }
            } catch (_: CloudFailure) { false }
            if (match) return ref.put("tag", old.tag)
        }
        val encrypted = seal(name, plain)
        remote.put(name, encrypted)
        uploaded += encrypted.size
        val stored = remote.read(name, encrypted.size)
        cloudCheck(stored?.bytes?.contentEquals(encrypted) == true)
        return ref.put("tag", stored!!.tag)
    }

    private fun loadBlock(kind: String, id: String, bytes: ByteArray): ByteArray {
        val plain = unlock(blockName(kind, id), bytes)
        if (blockId(kind, plain) != id) { plain.fill(0); throw CloudFailure(CloudIssue.INVALID) }
        return plain
    }

    private fun manifest(id: String, obj: RemoteBytes = readBlock("point", id)): JSONObject {
        val plain = loadBlock("point", id, obj.bytes)
        return try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
    }

    fun points(): List<PhonePoint> = readCatalog()?.points?.rows()?.map { it.point() } ?: throw CloudFailure(CloudIssue.MISSING)

    // A cut or a record deletion invalidates every previous generation. Publish
    // the revocation before bulk uploads so a failure cannot reauthorize old audio.
    fun revokeStale(epoch: String) {
        val old = readCatalog() ?: return
        if (old.epoch != epoch) publish(old, epoch, JSONArray())
    }

    fun save(
        scope: PhoneScope, epoch: String, archive: (OutputStream) -> Unit, recordings: () -> List<PhoneClip>,
        verify: () -> Unit, now: Long = System.currentTimeMillis(),
    ): PhonePoint {
        var catalog = readCatalog()
        if (catalog != null && catalog.epoch != epoch) catalog = publish(catalog, epoch, JSONArray())
        val tags = mutableMapOf<String, String>()
        val previous = catalog?.points?.optJSONObject(0)
        if (scope.audio && previous != null && previous.getInt("clips") > 0) {
            val last = try { manifest(previous.getString("id")) } catch (e: CloudFailure) {
                if (e.issue != CloudIssue.MISSING && e.issue != CloudIssue.INVALID) throw e
                null
            }
            last?.getJSONArray("clips")?.rows()?.forEach { clip ->
                if (clip.has("tag")) tags[clip.getString("id")] = clip.getString("tag")
            }
        }
        val points = buildPoints(catalog, scope, epoch, archive, recordings, now) { kind, bytes ->
            saveBlock(kind, bytes, if (kind == "pcm") tags else emptyMap())
        }
        verify()
        publish(catalog, epoch, points)
        return points.getJSONObject(0).point()
    }

    private fun buildPoints(
        catalog: Catalog?, scope: PhoneScope, epoch: String, archive: (OutputStream) -> Unit,
        recordings: () -> List<PhoneClip>, now: Long, block: (String, ByteArray) -> JSONObject,
    ): JSONArray {
        val text = JSONArray()
        ChunkWriter { bytes -> text.put(block("text", bytes).getString("id")) }.use(archive)
        cloudCheck(text.length() > 0)
        val clips = JSONArray()
        if (scope.audio) for (clip in recordings()) {
            active()
            val pcm = clip.pcm()
            try {
                cloudCheck(pcm.isNotEmpty() && pcm.size <= BLOCK && pcm.size % 2 == 0)
                clips.put(block("pcm", pcm).put("start", clip.start))
            } finally { pcm.fill(0) }
        }
        val payload = JSONObject().put("v", 1).put("text", text).put("clips", clips).put("epoch", epoch)
            .toString().toByteArray()
        cloudCheck(payload.size <= INDEX, CloudIssue.FULL)
        val ref = try { block("point", payload) } finally { payload.fill(0) }
        ref.remove("tag")
        ref.put("time", now).put("clips", clips.length()).put("private", scope.privateText).put("audio", scope.audio)
        val points = JSONArray().put(ref)
        catalog?.points?.rows()?.filterNot { it.getString("id") == ref.getString("id") }?.forEach(points::put)
        return points
    }

    private fun readBlock(kind: String, id: String): RemoteBytes {
        active()
        return remote.read(blockName(kind, id), (if (kind == "point") INDEX else BLOCK) + 28)
            ?: throw CloudFailure(CloudIssue.MISSING)
    }

    private fun inventory(catalog: Catalog, keep: Int, validate: Boolean): PhoneInventory {
        fun info(obj: RemoteBytes): StoredBlock {
            if (validate) cloudCheck(remote.canDelete(obj), CloudIssue.UNSUPPORTED)
            return StoredBlock(obj.length, obj.tag, obj.version, if (validate) sha256(obj.bytes).hexText() else null)
        }
        val inventory = PhoneInventory()
        inventory.scan(catalog.points, catalog.epoch, keep, ::blockName, { id ->
            val obj = readBlock("point", id)
            manifest(id, obj) to info(obj)
        }) { kind, id ->
            active()
            val metadata = if (validate) null else remote.read(blockName(kind, id), 0, true)
            if (metadata != null && metadata.length > 28) {
                cloudCheck(metadata.length <= BLOCK + 28)
                info(metadata)
            } else {
                val obj = readBlock(kind, id)
                val plain = loadBlock(kind, id, obj.bytes)
                try { cloudCheck(plain.isNotEmpty() && (kind != "pcm" || plain.size % 2 == 0)) }
                finally { plain.fill(0) }
                info(obj)
            }
        }
        return inventory
    }

    // Simulate the same chunking and keyed IDs locally. Never probe storage with
    // new content IDs or publish a revocation as a side effect of estimating.
    fun estimate(
        scope: PhoneScope, epoch: String, archive: (OutputStream) -> Unit,
        recordings: () -> List<PhoneClip>, first: Boolean = false, now: Long = System.currentTimeMillis(),
    ): BackupUsage {
        val prior = if (first) null else readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        cloudCheck(prior == null || prior.epoch == epoch, CloudIssue.CHANGED)
        val existing = prior?.let { inventory(it, Int.MAX_VALUE, false) } ?: PhoneInventory()
        val pending = hashSetOf<String>()
        var extra = 0L
        val points = buildPoints(prior, scope, epoch, archive, recordings, now) { kind, bytes ->
            val id = blockId(kind, bytes)
            val name = blockName(kind, id)
            val known = existing.blocks[name]
            if (known == null && pending.add(name)) extra += bytes.size + 28
            // New server-generated tags are unknown until upload.
            JSONObject().put("id", id).put("tag", known?.tag ?: if (known == null) "0".repeat(34) else null)
        }
        val indexSize = JSONObject().put("v", 1).put("epoch", epoch).put("points", points).toString().toByteArray().size + 28
        cloudCheck(indexSize <= INDEX + 28, CloudIssue.FULL)
        val oldSize = prior?.raw?.bytes?.size ?: 0
        if (!first) checkCatalog(prior)
        return BackupUsage(prior?.points?.length() ?: 0, oldSize + existing.used,
            extra + maxOf(0, indexSize - oldSize), extra + indexSize)
    }

    // The journal is private to this phone. Only reconsider an interrupted
    // deletion after checking every reference in the current live catalogue.
    private fun pending(inventory: PhoneInventory, receipt: ByteArray) {
        cloudCheck(receipt.size <= INDEX + 28)
        val plain = unlock(cleanupName, receipt)
        val names = try { JSONArray(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        repeat(names.length()) { i ->
            active()
            val name = names.getString(i)
            if (name in inventory.blocks) return@repeat
            val suffix = name.removePrefix(prefix)
            val kind = suffix.substringBefore('-')
            val id = suffix.substringAfter('-')
            cloudCheck(kind in listOf("text", "point", "pcm") && name == blockName(kind, id))
            val obj = remote.read(name, (if (kind == "point") INDEX else BLOCK) + 28) ?: return@repeat
            cloudCheck(remote.canDelete(obj), CloudIssue.UNSUPPORTED)
            loadBlock(kind, id, obj.bytes).fill(0)
            val ref = StoredBlock(obj.length, obj.tag, obj.version, sha256(obj.bytes).hexText())
            inventory.blocks[name] = ref
            inventory.exclusive[name] = ref
        }
    }

    private fun cleanupPlan(keep: Int, epoch: String, last: Long, receipt: ByteArray?): Triple<Catalog, PhoneInventory, CleanupPreview> {
        cloudCheck(keep in keepRange)
        val prior = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        cloudCheck(prior.epoch == epoch && prior.points.optJSONObject(0)?.point()?.time == last, CloudIssue.CHANGED)
        val count = (prior.points.length() - keep).coerceAtLeast(0)
        if (count == 0 && receipt == null) return Triple(prior, PhoneInventory(), CleanupPreview(keep, 0, 0, ""))
        cloudCheck(prior.raw.tag != null, CloudIssue.UNSUPPORTED)
        val inventory = inventory(prior, keep, true)
        if (receipt != null) pending(inventory, receipt)
        checkCatalog(prior)
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        digest.update(prior.raw.bytes)
        digest.update("${prior.raw.tag}/${prior.raw.version}".toByteArray())
        for ((name, obj) in inventory.blocks) {
            digest.update("$name/${obj.tag}/${obj.version}/${obj.digest}".toByteArray())
        }
        return Triple(prior, inventory, CleanupPreview(keep, count,
            inventory.exclusive.values.sumOf { it.length }, digest.digest().hexText()))
    }

    fun preview(keep: Int, epoch: String, last: Long, receipt: ByteArray? = null) = cleanupPlan(keep, epoch, last, receipt).third

    fun cleanup(preview: CleanupPreview, epoch: String, last: Long, receipt: ByteArray? = null,
                persist: (ByteArray) -> Unit = {}, verify: () -> Unit) {
        val (prior, inventory, checked) = cleanupPlan(preview.keep, epoch, last, receipt)
        cloudCheck(checked == preview && checked.reclaim > 0, CloudIssue.CHANGED)
        val names = JSONArray(inventory.exclusive.keys.toList()).toString().toByteArray()
        cloudCheck(names.size <= INDEX, CloudIssue.LOCAL)
        try { persist(seal(cleanupName, names)) } finally { names.fill(0) }
        verify()
        // The only writer for this namespace is the original phone, under the
        // worker mutex. A failed publication or readback must never start GC.
        val current = if (checked.remove == 0) prior else {
            val retained = JSONArray()
            repeat(preview.keep) { retained.put(prior.points.getJSONObject(it)) }
            publish(prior, epoch, retained)
        }
        try {
            cloudCheck(current.raw.tag != null, CloudIssue.UNSUPPORTED)
            fun unchanged(name: String, obj: StoredBlock) {
                active()
                val found = remote.read(name, 0, true) ?: throw CloudFailure(CloudIssue.MISSING)
                cloudCheck(found.tag == obj.tag && found.version == obj.version, CloudIssue.CHANGED)
            }
            // A retained block may have disappeared while the index was being
            // written. Leave all old objects intact if that happened.
            for ((name, obj) in inventory.blocks) {
                if (name !in inventory.exclusive) unchanged(name, obj)
            }
            for ((name, obj) in inventory.exclusive) {
                unchanged(name, obj)
                checkCatalog(current)
                verify()
                active()
                remote.delete(name, checkNotNull(obj.tag), obj.version)
                cloudCheck(remote.read(name, 0, true) == null, CloudIssue.CHANGED)
            }
            checkCatalog(current)
            verify()
        } catch (e: java.util.concurrent.CancellationException) { throw e }
        catch (_: Exception) { throw CloudFailure(CloudIssue.PARTIAL) }
    }

    fun checkPoint(point: PhonePoint, localEpoch: () -> String): String {
        val catalog = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        cloudCheck(catalog.points.rows().any { it.point() == point }, CloudIssue.CHANGED)
        val local = localEpoch()
        if (local.substringBefore('.') == catalog.epoch.substringBefore('.')) cloudCheck(local == catalog.epoch, CloudIssue.CHANGED)
        return catalog.epoch
    }

    // Stage ciphertext only. Recheck the current index after the final download,
    // before starting a database transaction or writing an unencrypted document.
    private fun <T> staged(
        cache: File, point: PhonePoint, localEpoch: () -> String, audio: Boolean,
        read: (List<Pair<File, String>>, JSONArray, () -> Unit) -> T,
    ): T {
        val epoch = checkPoint(point, localEpoch)
        val data = manifest(point.id)
        cloudCheck(data.getInt("v") == 1 && data.getString("epoch") == epoch)
        val clips = data.getJSONArray("clips")
        val text = data.getJSONArray("text")
        cloudCheck(text.length() > 0 && clips.length() == point.clips)
        if (audio) cloudCheck(point.clips > 0 && point.scope.audio, CloudIssue.MISSING)
        val kind = if (audio) "pcm" else "text"
        val files = ArrayList<Pair<File, String>>()
        try {
            repeat(if (audio) clips.length() else text.length()) { i ->
                active()
                val id = if (audio) clips.getJSONObject(i).getString("id") else text.getString(i)
                val bytes = remote.read(blockName(kind, id), BLOCK + 28)?.bytes ?: throw CloudFailure(CloudIssue.MISSING)
                loadBlock(kind, id, bytes).fill(0)
                val file = File.createTempFile("phone-recovery-", ".tmp", cache)
                files.add(file to id)
                file.writeBytes(bytes)
            }
            val verify = { cloudCheck(checkPoint(point, localEpoch) == epoch, CloudIssue.CHANGED) }
            verify()
            return read(files, clips, verify)
        } finally { files.forEach { it.first.delete() } }
    }

    fun <T> restoreText(cache: File, point: PhonePoint, localEpoch: () -> String, restore: (InputStream) -> T) =
        staged(cache, point, localEpoch, false) { files, _, _ ->
            val inputs = files.asSequence().map { (file, id) ->
                active()
                ByteArrayInputStream(loadBlock("text", id, file.readBytes()))
            }.iterator()
            SequenceInputStream(object : java.util.Enumeration<InputStream> {
                override fun hasMoreElements() = inputs.hasNext()
                override fun nextElement(): InputStream = inputs.next()
            }).use(restore)
        }

    fun exportAudio(cache: File, point: PhonePoint, localEpoch: () -> String, open: () -> OutputStream) {
        staged(cache, point, localEpoch, true) { files, clips, verify ->
            ZipOutputStream(open().buffered()).use { zip ->
                files.forEachIndexed { i, (file, id) ->
                    active()
                    val time = clips.getJSONObject(i).getLong("start")
                    val bytes = loadBlock("pcm", id, file.readBytes())
                    try {
                        cloudCheck(bytes.isNotEmpty() && bytes.size % 2 == 0)
                        val label = clipTime.format(Instant.ofEpochMilli(time))
                        zip.putNextEntry(ZipEntry("$label-$i.wav").apply { this.time = time })
                        zip.write(waveHeader(bytes.size))
                        zip.write(bytes)
                        zip.closeEntry()
                    } finally { bytes.fill(0) }
                }
                verify()
            }
        }
    }
}

private val clipTime = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH-mm-ss.SSS'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)
private fun waveHeader(size: Int) = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
    put("RIFF".toByteArray()); putInt(36 + size); put("WAVEfmt ".toByteArray()); putInt(16)
    putShort(1); putShort(1); putInt(16000); putInt(32000); putShort(2); putShort(16)
    put("data".toByteArray()); putInt(size)
}.array()

private class ChunkWriter(private val emit: (ByteArray) -> Unit) : OutputStream() {
    private val buffer = ByteArray(BLOCK)
    private var size = 0
    override fun write(b: Int) {
        buffer[size++] = b.toByte()
        if (size == BLOCK) send()
    }
    override fun write(b: ByteArray, off: Int, len: Int) {
        var offset = off
        while (offset < off + len) {
            val n = minOf(BLOCK - size, off + len - offset)
            b.copyInto(buffer, size, offset, offset + n)
            size += n
            offset += n
            if (size == BLOCK) send()
        }
    }
    private fun send() {
        val bytes = buffer.copyOf(size)
        buffer.fill(0, 0, size)
        size = 0
        try { emit(bytes) } finally { bytes.fill(0) }
    }
    override fun close() { if (size > 0) send() }
}
