package top.jinso.tacit.backup

import java.io.ByteArrayInputStream
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.SequenceInputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.Locale
import java.util.concurrent.CancellationException
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.data.readCloudPhoneArchive
import top.jinso.tacit.data.InvalidPhoneArchive
import top.jinso.tacit.core.requireLong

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
internal class PhoneInspection(val point: PhonePoint, val records: Int, val days: List<PhoneAudioDay>) {
    // An observation of this selection, never a persisted retention decision.
    val checkedAt = System.currentTimeMillis()
}

// Local calendar days are computed from the selected manifest. Keep both the
// point and zone fixed while the system document picker is in the foreground.
internal class PhoneAudioDay(
    val point: PhonePoint, val date: LocalDate, val first: Long, val zone: ZoneId,
    internal val ids: List<String>,
) {
    val clips get() = ids.size
}
internal data class PhoneRestoreList(val points: List<PhonePoint>, val interruptedIndex: String? = null)
internal interface PhoneIndexJournal {
    fun idsStartingWith(prefix: String): List<String>
    fun read(id: String): ByteArray?
    fun remember(id: String, receipt: ByteArray)
    fun forget(id: String)
}
internal class PhoneCleanupJournal(val read: () -> ByteArray?, val persist: (ByteArray) -> Unit)
internal class PhoneClip(
    val start: Long, val source: PhoneClipSource? = null, val retained: PhoneLine? = null, val pcm: () -> ByteArray,
)
internal enum class DocumentObject(val limit: Int) {
    TEXT(BLOCK + 28), PCM(BLOCK + 28), POINT(INDEX + 28), CATALOG(16 * 1024)
}
private class Catalog(val raw: RemoteBytes, val epoch: String, val points: JSONArray, val unfinished: Boolean = false)

private fun JSONArray.rows() = (0 until length()).map { getJSONObject(it) }
internal fun JSONObject.point() = PhonePoint(getString("id").also { cloudCheck(identifier.matches(it)) },
    getLong("time"), getInt("clips"), PhoneScope(getBoolean("private"), getBoolean("audio")))

// Each phone has a separate namespace. Content IDs are keyed, never plain hashes
// of speech. Device-local Keystore keys, pairing state and accounts stay outside it.
internal class PhoneBackup(
    private val storage: PhoneStorage?, secret: String, private val active: () -> Unit = {},
    private val onEmptyCatalog: () -> Unit = {},
    private val journal: PhoneIndexJournal? = null,
    private val currentEpoch: (() -> String)? = null,
    private val directory: ArchiveIndex? = null,
) : Closeable {
    // The initial estimate has no credentials or network transport.
    private val remote: PhoneStorage get() = storage ?: throw CloudFailure(CloudIssue.LOCAL)
    var uploaded = 0L
        private set
    var lineCatalog: PhoneLineCatalog? = null
        private set
    private val root = decodeKey(secret)
    private val prefix = "tacit-phone-v1-" + hmac(root, "namespace").hexText().take(32) + "-"
    private val key = hmac(root, "tacit-phone-backup/v1/aes")
    private val head = prefix + "index"
    // A timed-out WebDAV PUT can land after several later reads or writes. Never
    // replace an unresolved receipt with a new attempt's. Only the exact sealed
    // index matches this ID, which is also authenticated when sealing the receipt.
    private val publishing = prefix + if (directory == null) "publishing-" else "archive-publishing-"
    private fun pendingIndex(bytes: ByteArray) = publishing + sha256(bytes).hexText()
    // A digest-keyed rollback receipt only helps once the delayed PUT is visible.
    // One unresolved upload may coexist with multiple attempts to retract it.
    // Each unconditional retraction keeps its own receipt until we observe it.
    private val writing = head + "-writing"
    private val revoking = head + "-revoking"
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

    private fun readCatalog(currentEpoch: String? = null): Catalog? {
        active()
        val raw = remote.read(head, INDEX + 28) ?: run {
            directory?.check(null, false)
            return null
        }
        val plain = unlock(head, raw.bytes)
        val data = try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        cloudCheck(data.getInt("v") == 1)
        // A Drive file shares the recovery key with its separate directory.
        // A complete but stale single-file snapshot is never an archive index.
        cloudCheck(if (directory == null) !data.has("archive") else data.opt("archive") == 1)
        directory?.observedRevision(data.requireLong("revision"))
        val epoch = data.getString("epoch")
        val points = data.getJSONArray("points")
        // The whole generation must be revoked first, even if the local receipt is unreadable.
        if (directory == null && currentEpoch != null && currentEpoch != epoch) return catalog(raw, epoch, points)
        val id = pendingIndex(raw.bytes)
        val encrypted = journal?.read(id)
        val digest = id.removePrefix(publishing)
        if (encrypted != null) {
            val receipt = unlock(id, encrypted)
            val pending = try { JSONObject(String(receipt, Charsets.UTF_8)) } finally { receipt.fill(0) }
            if (directory != null) {
                cloudCheck(pending.opt("base") == directory.expected.orEmpty(), CloudIssue.CHANGED)
                directory.check(digest, true)
            }
            // Readers see the predecessor without writing to cloud.
            val prior = points.rows().drop(1).toMutableList()
            if (pending.has("replaced")) prior.add(pending.getInt("at"), pending.getJSONObject("replaced"))
            return catalog(raw, epoch, JSONArray(prior), unfinished = true)
        }
        directory?.check(digest, false)
        return catalog(raw, epoch, points)
    }

    private fun catalog(raw: RemoteBytes, epoch: String, points: JSONArray, unfinished: Boolean = false): Catalog {
        // Only use a verified index. A network failure alone says nothing about recoverability.
        if (points.length() == 0) onEmptyCatalog()
        return Catalog(raw, epoch, points, unfinished)
    }

    // buildPoints prepends one point, replacing a prior occurrence of the same ID.
    // A small encrypted local receipt suffices to undo that change after a restart.
    private fun rememberIndex(id: String, prior: Catalog?, point: JSONObject?) {
        val receipt = JSONObject()
        if (directory != null) receipt.put("base", directory.expected.orEmpty())
        if (point != null) prior?.points?.rows()?.forEachIndexed { i, row ->
            if (row.getString("id") == point.getString("id")) receipt.put("at", i).put("replaced", row)
        }
        val data = receipt.toString().toByteArray()
        val encrypted = try { seal(id, data) } finally { data.fill(0) }
        checkNotNull(journal).remember(id, encrypted)
    }

    private fun checkCatalog(prior: Catalog?): RemoteBytes? {
        active()
        val current = remote.read(head, INDEX + 28)
        // A newly written Apache WebDAV object can acquire a strong ETag on
        // the second read. Use it only after verifying the exact bytes and
        // object version. Never weaken an existing precondition.
        cloudCheck(if (prior == null) current == null else current?.bytes?.contentEquals(prior.raw.bytes) == true &&
            (prior.raw.tag == null || current.tag == prior.raw.tag) && current.version == prior.raw.version, CloudIssue.CHANGED)
        return current
    }

    private fun validatedForCleanup(catalog: Catalog): Catalog {
        if (catalog.raw.tag != null) return catalog
        if (catalog.raw.weakTag) {
            active()
            Thread.sleep(1_250)
        }
        val raw = checkCatalog(catalog) ?: throw CloudFailure(CloudIssue.CHANGED)
        cloudCheck(raw.tag != null, CloudIssue.UNSUPPORTED)
        return Catalog(raw, catalog.epoch, catalog.points, catalog.unfinished)
    }

    private fun checkOutstandingWrites(prior: Catalog?, revocation: Boolean = false) {
        val log = journal ?: return
        var blocked = false
        // A delayed upload and its revocation can arrive in either order.
        // Always settle the one we observed even if the other still blocks us.
        val observed = prior?.let { sha256(it.raw.bytes) }
        for (slot in log.idsStartingWith(revoking) + writing) {
            val encrypted = log.read(slot) ?: continue
            val digest = try { unlock(slot, encrypted) } catch (failure: CloudFailure) {
                // An empty replacement discloses nothing, even if the previous
                // withdrawal timed out and the stale upload landed second.
                if (revocation) continue
                throw failure
            }
            if (observed != null && digest.contentEquals(observed)) {
                log.forget(slot)
            } else if (!revocation) blocked = true
        }
        cloudCheck(!blocked, CloudIssue.CHANGED)
    }

    private fun sealedCatalog(epoch: String, points: JSONArray): ByteArray {
        val data = JSONObject().put("v", 1).put("epoch", epoch).put("points", points)
            .apply { if (directory != null) put("archive", 1).put("revision", directory.revision + 1) }
            .toString().toByteArray()
        cloudCheck(data.size <= INDEX, CloudIssue.FULL)
        return try { seal(head, data) } finally { data.fill(0) }
    }

    private fun publish(
        prior: Catalog?, epoch: String, points: JSONArray,
        verifyMaintenance: (() -> Unit)? = null, verify: (() -> Unit)? = null,
    ): Catalog {
        active()
        val bytes = sealedCatalog(epoch, points)
        // Some WebDAV servers do not return strong ETags. Recheck the exact previous object as well.
        val priorTag = checkCatalog(prior)?.tag
        if (directory != null) {
            // Strict CAS, including first creation. Retain a rollback receipt for
            // *every* attempted head, including an empty withdrawal. A lost reply
            // can only be settled against the same previously committed head.
            cloudCheck(directory.writer && (prior == null || priorTag != null), CloudIssue.ACCESS)
            val id = pendingIndex(bytes)
            fun check() {
                active()
                verify?.invoke()
                cloudCheck(currentEpoch?.invoke() == epoch, CloudIssue.CHANGED)
            }
            check()
            rememberIndex(id, prior, points.optJSONObject(0))
            try {
                remote.put(head, bytes, priorTag, prior == null, ::check)
            } catch (failure: CloudFailure) {
                if (failure.writeRejected) journal?.forget(id)
                throw failure
            }
            uploaded += bytes.size
            val stored = remote.read(head, INDEX + 28)
            cloudCheck(stored?.bytes?.contentEquals(bytes) == true, CloudIssue.CHANGED)
            check()
            directory.observedRevision(directory.revision + 1)
            return catalog(checkNotNull(stored), epoch, points)
        }
        checkOutstandingWrites(prior, revocation = points.length() == 0)
        active()
        // A receipt stays live through readback, final validation and the local
        // transaction that records success. Never retire it on an HTTP response alone.
        val receipt = if (verify != null && journal != null) pendingIndex(bytes) else null
        if (receipt != null) rememberIndex(receipt, prior, points.getJSONObject(0))
        val slot = if (points.length() == 0) "$revoking-" + sha256(bytes).hexText() else writing
        var recorded = false
        fun refused() {
            if (recorded) journal?.forget(slot)
            if (receipt != null) journal?.forget(receipt)
        }
        // Only discard a receipt before sending, or after an explicit refusal when
        // no retry has been sent. A timeout may still produce a late write.
        fun beforeWrite(conditional: Boolean) {
            try {
                if (!conditional && !recorded && journal != null) {
                    journal.remember(slot, seal(slot, sha256(bytes)))
                    recorded = true
                }
                active()
                // Trimming and repairing an existing catalog also publish points,
                // but must never create an upload receipt or roll back a new writer.
                when {
                    verify != null -> verify()
                    verifyMaintenance != null -> verifyMaintenance()
                    points.length() > 0 && currentEpoch != null -> cloudCheck(currentEpoch() == epoch, CloudIssue.CHANGED)
                }
            } catch (failure: Exception) {
                refused()
                throw failure
            }
        }
        beforeWrite(conditional = priorTag != null || remote is DriveArchiveStorage)
        try {
            try {
                remote.put(head, bytes, priorTag, prior == null) { beforeWrite(conditional = remote is DriveArchiveStorage) }
            } catch (failure: CloudFailure) {
                if (failure.writeRejected) refused()
                throw failure
            }
            uploaded += bytes.size
            val stored = remote.read(head, bytes.size)
            cloudCheck(stored?.bytes?.contentEquals(bytes) == true, CloudIssue.CHANGED)
            if (recorded) journal?.forget(slot)
            return catalog(stored!!, epoch, points)
        } finally {
            // The server may have accepted the PUT even if its reply was lost. Undo only
            // our exact index, never a newer writer's or a previously revoked generation.
            try {
                verify?.invoke()
            } catch (cancel: CancellationException) { throw cancel }
            catch (changed: Exception) {
                val current = remote.read(head, INDEX + 28)
                if (current != null && current.bytes.contentEquals(bytes)) {
                    publish(Catalog(current, epoch, points), epoch, prior?.points ?: JSONArray())
                    if (receipt != null) journal?.forget(receipt)
                }
                throw changed
            }
        }
    }

    private fun blockId(kind: String, plain: ByteArray) = hmac(root, kind + "/" + sha256(plain).hexText()).hexText()
    private fun blockName(kind: String, id: String): String {
        cloudCheck(identifier.matches(id))
        return prefix + kind + "-" + id
    }

    private class Renewal(val name: String, val size: Int, val digest: ByteArray, val priorTag: String?, val weak: Boolean)

    // On WebDAV, files modified in the last second can have weak validators.
    // Wait once for the batch, off the main thread. Keep only ciphertext digests.
    private fun verifyRenewals(renewals: List<Renewal>) {
        if (renewals.any { it.weak }) {
            active()
            Thread.sleep(1_250)
        }
        for (item in renewals) {
            active()
            val stored = remote.read(item.name, item.size) ?: throw CloudFailure(CloudIssue.MISSING)
            cloudCheck(item.digest.contentEquals(sha256(stored.bytes)), CloudIssue.CHANGED)
            cloudCheck(remote.canDelete(stored), CloudIssue.UNSUPPORTED)
            cloudCheck(stored.tag != null && stored.tag != item.priorTag, CloudIssue.CHANGED)
        }
    }

    private fun saveBlock(kind: String, plain: ByteArray, tags: Map<String, String>, pendingDeletes: MutableSet<String>,
                          renewals: MutableList<Renewal>,
                          beforePut: (() -> Unit)?): JSONObject {
        active()
        val id = blockId(kind, plain)
        val name = blockName(kind, id)
        val ref = JSONObject().put("id", id)
        val pending = pendingDeletes.remove(name)
        val oldTag = tags[id]?.takeUnless { pending }
        if (oldTag != null && remote.read(name, 0, true)?.tag == oldTag) return ref.put("tag", oldTag)
        val old = remote.read(name, plain.size + 28)
        if (old != null) {
            val match = try {
                val opened = unlock(name, old.bytes)
                try { opened.contentEquals(plain) } finally { opened.fill(0) }
            } catch (_: CloudFailure) { false }
            if (match && !pending) return ref.put("tag", old.tag)
            if (directory != null) throw CloudFailure(CloudIssue.INVALID)
            if (pending) {
                cloudCheck(match, CloudIssue.CHANGED)
                cloudCheck(remote.canDelete(old), CloudIssue.UNSUPPORTED)
            }
        }
        // A previous conditional DELETE may still be in flight. Write fresh
        // ciphertext under the same content ID and verify that the delayed
        // request can only address the old ETag (or the old B2 version).
        val encrypted = seal(name, plain)
        // A remote lookup can outlive the selection that supplied this PCM.
        beforePut?.invoke()
        if (directory != null) remote.put(name, encrypted, create = true, beforeRetry = beforePut)
        else remote.put(name, encrypted, priorTag = if (pending && old?.version == null) old?.tag else null)
        uploaded += encrypted.size
        val stored = remote.read(name, encrypted.size) ?: throw CloudFailure(CloudIssue.INVALID)
        cloudCheck(stored.bytes.contentEquals(encrypted))
        if (pending && stored.tag == null && stored.version == null && old?.version == null) {
            renewals += Renewal(name, encrypted.size, sha256(encrypted), old?.tag, stored.weakTag)
        } else if (pending) {
            cloudCheck(remote.canDelete(stored), CloudIssue.UNSUPPORTED)
            val changed = if (old?.version != null) stored.version != null && stored.version != old.version
                else stored.tag != null && stored.tag != old?.tag
            cloudCheck(changed, CloudIssue.CHANGED)
        }
        return ref.put("tag", stored.tag)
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

    fun restoreList(): PhoneRestoreList {
        val index = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        val points = index.points.rows().map { it.point() }
        // A first upload can be interrupted before the phone has saved its connection.
        // Only this installation holds the authenticated receipt for that exact index.
        val pending = if (index.unfinished && points.isEmpty()) sha256(index.raw.bytes).hexText() else null
        return PhoneRestoreList(points, pending)
    }

    fun points() = restoreList().points

    fun archiveSelection(localEpoch: (ArchiveSelection) -> String): ArchiveSelection {
        val access = checkNotNull(directory)
        val index = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        val points = index.points.rows().map { it.point() }
        cloudCheck(!index.unfinished && points.all { it.scope == PhoneScope.All && it.clips >= 0 } &&
            points.map { it.id }.toSet().size == points.size)
        val selection = ArchiveSelection(checkNotNull(access.observed), index.epoch, access.revision, points)
        cloudCheck(archiveAllowsHistory(index.epoch, localEpoch(selection)), CloudIssue.CHANGED)
        return selection
    }

    fun withdrawUnconfirmed(expected: String) {
        val index = readCatalog() ?: throw CloudFailure(CloudIssue.CHANGED)
        cloudCheck(index.unfinished && index.points.length() == 0 &&
            sha256(index.raw.bytes).hexText() == expected, CloudIssue.CHANGED)
        publish(index, index.epoch, index.points)
        journal?.forget(pendingIndex(index.raw.bytes))
    }

    // Revoke a stale generation or repair the interrupted publication before
    // opening the recorder. A failed replacement must not reauthorize old audio.
    private fun prepareCatalog(epoch: String): Catalog? {
        val old = readCatalog(epoch)
        val current = when {
            old == null -> null
            old.epoch != epoch -> publish(old, epoch, JSONArray())
            // The next archive CAS can replace an interrupted head directly
            // using its authenticated predecessor. It must not create a gap.
            old.unfinished && directory == null -> publish(old, epoch, old.points)
            else -> old
        }
        if (old != null && current !== old && directory == null) journal?.forget(pendingIndex(old.raw.bytes))
        return current
    }

    fun revokeStale(epoch: String) { prepareCatalog(epoch) }

    fun save(
        scope: PhoneScope, epoch: String, archive: (OutputStream) -> Unit, recordings: () -> List<PhoneClip>,
        verify: () -> Unit, now: Long = System.currentTimeMillis(), verifyAudio: (() -> Unit)? = null,
        cleanupJournal: PhoneCleanupJournal? = null, stageLines: ((List<SealedPhoneLines>) -> Unit)? = null,
        commit: ((PhonePoint, String) -> Unit)? = null,
    ): PhonePoint {
        lineCatalog = null
        if (directory != null) cloudCheck(directory.writer && journal != null &&
            scope == PhoneScope.All && cleanupJournal == null && commit != null, CloudIssue.ACCESS)
        val catalog = prepareCatalog(epoch)
        if (directory == null) checkOutstandingWrites(catalog)
        val pendingDeletes = cleanupJournal?.let { it.read() }?.let(::cleanupNames) ?: mutableSetOf()
        val candidates = pendingDeletes.size
        val tags = mutableMapOf<String, String>()
        val previous = catalog?.points?.optJSONObject(0)
        if (scope.audio && previous != null && previous.getInt("clips") > 0) {
            val last = try { manifest(previous.getString("id")) } catch (e: CloudFailure) {
                if (directory != null || e.issue != CloudIssue.MISSING && e.issue != CloudIssue.INVALID) throw e
                null
            }
            last?.getJSONArray("clips")?.rows()?.forEach { clip ->
                if (clip.has("tag")) tags[clip.getString("id")] = clip.getString("tag")
            }
        }
        val checkAudio = verifyAudio?.takeIf { scope.audio }
        val renewals = mutableListOf<Renewal>()
        val points = buildPoints(catalog, scope, epoch, archive, recordings, now, stageLines) { kind, bytes ->
            saveBlock(kind, bytes, if (kind == "pcm") tags else emptyMap(), pendingDeletes, renewals,
                if (kind == "text") verify.takeIf { directory != null } else checkAudio)
        }
        verifyRenewals(renewals)
        if (directory != null) {
            // Only sample the predecessor authenticated by prepareCatalog.
            // A withdrawal has already replaced it with an empty catalog.
            verify()
            directory.audit = auditArchive(directory.audit, catalog?.points?.rows().orEmpty(),
                { point -> checkedManifest(point, epoch) },
                { kind, id ->
                    val bytes = readBlock(kind, id).bytes
                    if (kind == "pcm") checkAudioBlock(id, bytes)
                    else loadBlock(kind, id, bytes).fill(0)
                })
        }
        val published = publish(catalog, epoch, points) {
            verify()
            checkAudio?.invoke()
        }
        val created = points.getJSONObject(0).point()
        val id = pendingIndex(published.raw.bytes)
        if (stageLines != null && scope.audio) lineCatalog = published.lineCatalog()
        if (commit != null) commit(created, id) else journal?.forget(id)
        // Strict CAS prevents a delayed older write after this commit. Cleanup
        // is local only and must not turn a successful publication into a failure.
        if (directory != null) try {
            journal?.idsStartingWith(publishing)?.forEach { journal.forget(it) }
        } catch (_: Exception) { }
        // Only a committed backup may retire its newly live objects from the
        // cleanup list. An I/O failure here just means renewing them again.
        if (cleanupJournal != null && pendingDeletes.size < candidates) {
            try { cleanupJournal.persist(sealCleanup(pendingDeletes)) } catch (_: IOException) { }
        }
        return created
    }

    // A document has a fresh key and one immutable generation. Stream the same
    // objects as a first cloud backup without a remote account or a write journal.
    fun writeDocument(
        epoch: String, archive: (OutputStream) -> Unit, recordings: () -> List<PhoneClip>,
        put: (String, ByteArray) -> Unit,
    ) {
        val seen = hashSetOf<String>()
        var references = 0
        val points = buildPoints(null, PhoneScope.All, epoch, archive, recordings, System.currentTimeMillis()) { kind, plain ->
            active()
            cloudCheck(++references <= DOCUMENT_BLOCKS, CloudIssue.FULL)
            val id = blockId(kind, plain)
            val name = blockName(kind, id)
            if (seen.add(name)) put(name, seal(name, plain))
            JSONObject().put("id", id)
        }
        put(head, sealedCatalog(epoch, points))
    }

    // Bind the framing and *all* encrypted objects, even for a text-only restore.
    fun documentTag(digest: ByteArray) = hmac(root, "tacit-phone-file/v1/" + digest.hexText())

    fun documentObject(name: String): DocumentObject {
        if (name == head) return DocumentObject.CATALOG
        cloudCheck(name.startsWith(prefix))
        val suffix = name.removePrefix(prefix)
        cloudCheck(identifier.matches(suffix.substringAfter('-')))
        return when (suffix.substringBefore('-')) {
            "point" -> DocumentObject.POINT
            "text" -> DocumentObject.TEXT
            "pcm" -> DocumentObject.PCM
            else -> throw CloudFailure(CloudIssue.INVALID)
        }
    }

    fun documentPoint(names: Set<String>, localEpoch: () -> String): PhonePoint {
        val index = readCatalog() ?: throw CloudFailure(CloudIssue.INVALID)
        cloudCheck(!index.unfinished && index.points.length() == 1)
        val point = index.points.getJSONObject(0).point()
        cloudCheck(point.scope == PhoneScope.All && point.clips in 0..DOCUMENT_BLOCKS)
        val contents = inventory(index, 1, validate = false)
        cloudCheck(contents.blocks.size + 1 == names.size && names.containsAll(contents.blocks.keys))
        checkPoint(point, localEpoch)
        return point
    }

    private fun buildPoints(
        catalog: Catalog?, scope: PhoneScope, epoch: String, archive: (OutputStream) -> Unit,
        recordings: () -> List<PhoneClip>, now: Long, stageLines: ((List<SealedPhoneLines>) -> Unit)? = null,
        block: (String, ByteArray) -> JSONObject,
    ): JSONArray {
        val text = JSONArray()
        ChunkWriter { bytes -> text.put(block("text", bytes).getString("id")) }.use(archive)
        cloudCheck(text.length() > 0)
        val clips = JSONArray()
        val selected = if (scope.audio) recordings() else emptyList()
        for (clip in selected) {
            active()
            val prior = clip.retained
            if (prior != null) {
                // Retain only an immutable object. Never send expired sound
                // back through the recorder, the upload path or a model.
                cloudCheck(directory?.writer == true && prior.fromArchive && prior.standaloneTag != null &&
                    prior.epoch != epoch && prior.catalog == directory.expected, CloudIssue.CHANGED)
                val part = prior.first
                clips.put(JSONObject().put("id", part.id).put("tag", prior.standaloneTag).put("start", part.start))
                continue
            }
            val pcm = clip.pcm()
            try {
                cloudCheck(pcm.isNotEmpty() && pcm.size <= BLOCK && pcm.size % 2 == 0)
                clip.source?.let { cloudCheck(it.count == pcm.size / 2, CloudIssue.CHANGED) }
                clips.put(block("pcm", pcm).put("start", clip.start))
            } finally { pcm.fill(0) }
        }
        val payload = JSONObject().put("v", 1).put("text", text).put("clips", clips).put("epoch", epoch)
            .toString().toByteArray()
        cloudCheck(payload.size <= INDEX, CloudIssue.FULL)
        val ref = try { block("point", payload) } finally { payload.fill(0) }
        ref.remove("tag")
        ref.put("time", now).put("clips", clips.length()).put("private", scope.privateText).put("audio", scope.audio)
        if (stageLines != null) stagePhoneLines(ref, epoch, selected, clips, ::seal, stageLines, active, directory != null)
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
    private fun sealCleanup(objects: Set<String>): ByteArray {
        val names = JSONArray(objects.toList()).toString().toByteArray()
        cloudCheck(names.size <= INDEX, CloudIssue.LOCAL)
        return try { seal(cleanupName, names) } finally { names.fill(0) }
    }

    private fun cleanupNames(receipt: ByteArray): MutableSet<String> {
        cloudCheck(receipt.size <= INDEX + 28)
        val plain = unlock(cleanupName, receipt)
        val names = try { JSONArray(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        return (0 until names.length()).mapTo(linkedSetOf()) { names.getString(it) }
    }

    private fun pending(inventory: PhoneInventory, receipt: ByteArray) {
        for (name in cleanupNames(receipt)) {
            active()
            if (name in inventory.blocks) continue
            val suffix = name.removePrefix(prefix)
            val kind = suffix.substringBefore('-')
            val id = suffix.substringAfter('-')
            cloudCheck(kind in listOf("text", "point", "pcm") && name == blockName(kind, id))
            val obj = remote.read(name, (if (kind == "point") INDEX else BLOCK) + 28) ?: continue
            cloudCheck(remote.canDelete(obj), CloudIssue.UNSUPPORTED)
            loadBlock(kind, id, obj.bytes).fill(0)
            val ref = StoredBlock(obj.length, obj.tag, obj.version, sha256(obj.bytes).hexText())
            inventory.blocks[name] = ref
            inventory.exclusive[name] = ref
        }
    }

    private fun cleanupPlan(keep: Int, epoch: String, last: Long, receipt: ByteArray?): Triple<Catalog, PhoneInventory, CleanupPreview> {
        cloudCheck(keep in keepRange)
        val loaded = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        // A writer's local rollback view may hide a point that is live to a
        // second phone. Never collect blocks using that view.
        cloudCheck(!loaded.unfinished && loaded.epoch == epoch && loaded.points.optJSONObject(0)?.point()?.time == last,
            CloudIssue.CHANGED)
        checkOutstandingWrites(loaded)
        val count = (loaded.points.length() - keep).coerceAtLeast(0)
        if (count == 0 && receipt == null) return Triple(loaded, PhoneInventory(), CleanupPreview(keep, 0, 0, ""))
        val prior = validatedForCleanup(loaded)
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
                persist: (ByteArray) -> Unit = {}, onCatalog: (PhoneLineCatalog) -> Unit = {}, verify: () -> Unit) {
        val (prior, inventory, checked) = cleanupPlan(preview.keep, epoch, last, receipt)
        cloudCheck(checked == preview && checked.reclaim > 0, CloudIssue.CHANGED)
        persist(sealCleanup(inventory.exclusive.keys))
        verify()
        // The only writer for this namespace is the original phone, under the
        // worker mutex. A failed publication or readback must never start GC.
        // A lost conditional PUT may still reference objects in the cleanup
        // receipt. Even when the list stays the same, rotate the index ETag
        // before deleting anything so that request can no longer succeed.
        val fence = journal?.idsStartingWith(publishing)?.isNotEmpty() == true
        val published = if (checked.remove == 0 && !fence) prior else {
            val retained = JSONArray()
            repeat(minOf(preview.keep, prior.points.length())) { retained.put(prior.points.getJSONObject(it)) }
            publish(prior, epoch, retained, verifyMaintenance = verify)
        }
        try {
            val current = validatedForCleanup(published)
            if (fence) cloudCheck(current.raw.tag != prior.raw.tag, CloudIssue.CHANGED)
            // The index was read back. Its withdrawals apply even if reclaiming the first
            // unreferenced object fails. Do not wait for garbage collection to stop a player.
            verify()
            val retainedLines = current.lineCatalog()
            onCatalog(retainedLines)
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
            lineCatalog = retainedLines
        } catch (e: java.util.concurrent.CancellationException) { throw e }
        catch (_: Exception) { throw CloudFailure(CloudIssue.PARTIAL) }
    }

    fun checkPoint(point: PhonePoint, localEpoch: () -> String): String {
        val catalog = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        cloudCheck(catalog.points.rows().any { it.point() == point }, CloudIssue.CHANGED)
        val local = localEpoch()
        if (directory != null) cloudCheck(archiveAllowsHistory(catalog.epoch, local), CloudIssue.CHANGED)
        else if (local.substringBefore('.') == catalog.epoch.substringBefore('.')) cloudCheck(local == catalog.epoch, CloudIssue.CHANGED)
        return catalog.epoch
    }

    private fun Catalog.lineCatalog() = PhoneLineCatalog(sha256(raw.bytes).hexText(),
        List(points.length()) { points.getJSONObject(it).getString("id") })

    fun localLines(access: PhoneLineAccess) = access.openLines(::unlock)

    // Called only for an original that was admitted by the *new* export.
    // Re-open the old locally committed receipt against that exact text. A
    // correction, different owner or old receipt without ownership proof
    // cannot produce a new locator, even if all of the cloud bytes remain.
    fun retainArchiveClip(access: PhoneLineAccess, playable: (String, String) -> Boolean): PhoneClip? {
        cloudCheck(directory?.writer == true && access.fromArchive && access.catalog == directory.expected)
        val lines = try { localLines(access) }
        catch (_: CloudFailure) { return null }
        catch (_: org.json.JSONException) { return null }
        val first = lines.values.firstOrNull() ?: return null
        val part = first.first
        if (first.standaloneTag == null || lines.values.any { it.next != null } ||
            lines.size != access.record.getString("body").count { it == '\n' } + 1 ||
            !playable(part.clip, access.receipt.root)) return null
        // A corrupt or absent block cannot be retained. It must not lock
        // unrelated verified recordings out of the replacement generation.
        // Abort on transport, authorization or concurrent index changes.
        active()
        val found = try { remote.read(blockName("pcm", part.id), 0, head = true) }
        catch (e: CloudFailure) {
            if (e.issue != CloudIssue.INVALID && e.issue != CloudIssue.MISSING) throw e
            null
        } ?: return null
        if (found.tag != first.standaloneTag || found.length != part.count * 2L + 28) return null
        val publication = PhonePublishedLines(access.receipt.root, access.version,
            lines.values.map { it.line to it.audio }, standalone = true)
        val source = PhoneClipSource(part.clip, part.count) { publication }
        return PhoneClip(part.start, source, first) { throw CloudFailure(CloudIssue.ACCESS) }
    }

    // No list scan for a replacement point. A local receipt pins one exact publication, and the
    // current phone's committed catalog digest prevents replay of a previously valid cloud index.
    fun readLine(target: PhoneLine, authorized: ((PhoneLineAccess) -> Unit) -> Unit, deliver: (ByteArray) -> Unit) {
        cloudCheck(target.fromArchive == (directory != null), CloudIssue.CHANGED)
        fun checkAccess(action: () -> Unit = {}) {
            active()
            var granted = false
            authorized { live ->
                cloudCheck(!granted && live.catalog == target.catalog && live.epoch == target.epoch && live.version == target.version &&
                    localLines(live)[target.line] == target, CloudIssue.CHANGED)
                active()
                granted = true
                action()
            }
            cloudCheck(granted, CloudIssue.CHANGED)
        }
        checkAccess()
        val catalog = readCatalog() ?: throw CloudFailure(CloudIssue.MISSING)
        cloudCheck(!catalog.unfinished && catalog.epoch == target.epoch && target.point.scope.audio &&
            sha256(catalog.raw.bytes).hexText() == target.catalog &&
            (0 until catalog.points.length()).count { catalog.points.getJSONObject(it).point() == target.point } == 1,
            CloudIssue.CHANGED)
        checkAccess()
        // This receipt was sealed from the exact objects serialized by buildPoints.
        // loadBlock authenticates the entire manifest and recomputes its keyed content ID.
        // No need to allocate JSON objects for every clip in a year just to check one binding.
        val pointId = target.point.id
        loadBlock("point", pointId, readBlock("point", pointId).bytes).fill(0)
        val from = target.audio.startSample
        val after = target.audio.endSample
        val tail = target.audio.continuation?.samples ?: 0
        val output = ByteArray((after - from + tail) * 2)
        try {
            fun copy(block: PhoneLineBlock, includeTail: Boolean) {
                checkAccess()
                val pcm = loadBlock("pcm", block.id, readBlock("pcm", block.id).bytes)
                try {
                    cloudCheck(pcm.size == block.count * 2)
                    if (block == target.first) pcm.copyInto(output, 0, from * 2, after * 2)
                    if (includeTail) {
                        cloudCheck(pcm.size == checkNotNull(target.next).count * 2)
                        pcm.copyInto(output, (after - from) * 2, 0, tail * 2)
                    }
                } finally { pcm.fill(0) }
            }
            val next = target.next
            copy(target.first, next?.id == target.first.id)
            if (next != null && next.id != target.first.id) copy(next, true)
            checkCatalog(catalog)
            active()
            // The last authorization and AudioTrack start share the recorder and Vault locks.
            checkAccess { deliver(output) }
        } finally { output.fill(0) }
    }

    private class StagedBlock(val id: String, val file: File?)

    private fun openStaged(kind: String, block: StagedBlock): ByteArray {
        val bytes = block.file?.readBytes() ?: readBlock(kind, block.id).bytes
        return loadBlock(kind, block.id, bytes)
    }

    private fun checkedManifest(point: PhonePoint, epoch: String): JSONObject {
        val data = manifest(point.id)
        cloudCheck(data.getInt("v") == 1 && data.getString("epoch") == epoch)
        cloudCheck(data.getJSONArray("clips").length() == point.clips && (point.scope.audio || point.clips == 0))
        cloudCheck(data.getJSONArray("text").length() > 0)
        return data
    }

    private fun days(point: PhonePoint, clips: JSONArray, zone: ZoneId): List<PhoneAudioDay> {
        val ids = mutableMapOf<LocalDate, MutableList<String>>()
        val starts = mutableMapOf<LocalDate, Long>()
        repeat(clips.length()) { i ->
            active()
            val entry = clips.getJSONObject(i)
            val start = entry.getLong("start")
            val day = Instant.ofEpochMilli(start).atZone(zone).toLocalDate()
            val id = entry.getString("id")
            cloudCheck(identifier.matches(id))
            ids.getOrPut(day) { mutableListOf() }.add(id)
            starts[day] = minOf(start, starts[day] ?: start)
        }
        return ids.keys.sortedDescending().map { day ->
            PhoneAudioDay(point, day, starts.getValue(day), zone, ids.getValue(day))
        }
    }

    // Listing one point fetches the encrypted index, never its text or audio.
    fun recordingDays(point: PhonePoint, localEpoch: () -> String, zone: ZoneId = ZoneId.systemDefault()): List<PhoneAudioDay> {
        val epoch = checkPoint(point, localEpoch)
        val result = days(point, checkedManifest(point, epoch).getJSONArray("clips"), zone)
        cloudCheck(checkPoint(point, localEpoch) == epoch, CloudIssue.CHANGED)
        return result
    }

    private fun selectDay(point: PhonePoint, clips: JSONArray, day: PhoneAudioDay?): JSONArray {
        if (day == null) return clips
        cloudCheck(day.point == point, CloudIssue.CHANGED)
        val selected = JSONArray()
        repeat(clips.length()) { i ->
            active()
            val row = clips.getJSONObject(i)
            if (Instant.ofEpochMilli(row.getLong("start")).atZone(day.zone).toLocalDate() == day.date) {
                cloudCheck(day.ids.getOrNull(selected.length()) == row.getString("id"), CloudIssue.CHANGED)
                selected.put(row)
            }
        }
        cloudCheck(selected.length() == day.clips && day.clips > 0, CloudIssue.CHANGED)
        return selected
    }

    // Stage ciphertext only. Recheck the current index after the final download,
    // before starting a database transaction or writing an unencrypted document.
    private fun <T> staged(
        cache: File, point: PhonePoint, localEpoch: () -> String, audio: Boolean, day: PhoneAudioDay? = null,
        read: (List<StagedBlock>, JSONArray, () -> Unit) -> T,
    ): T {
        val epoch = checkPoint(point, localEpoch)
        val data = checkedManifest(point, epoch)
        val clips = selectDay(point, data.getJSONArray("clips"), day)
        val text = data.getJSONArray("text")
        if (audio) cloudCheck(point.clips > 0 && point.scope.audio, CloudIssue.MISSING)
        val kind = if (audio) "pcm" else "text"
        val blocks = ArrayList<StagedBlock>()
        val staged = mutableMapOf<String, StagedBlock>()
        try {
            repeat(if (audio) clips.length() else text.length()) { i ->
                active()
                val id = if (audio) clips.getJSONObject(i).getString("id") else text.getString(i)
                val saved = staged[id]
                if (saved != null) {
                    blocks.add(saved)
                    return@repeat
                }
                val bytes = remote.read(blockName(kind, id), BLOCK + 28)?.bytes ?: throw CloudFailure(CloudIssue.MISSING)
                if (audio) checkAudioBlock(id, bytes) else loadBlock(kind, id, bytes).fill(0)
                // A document already has immutable ciphertext in a private scratch
                // descriptor. Never double its disk use or re-open the provider.
                val file = if (storage is PhoneDocumentStorage) null
                    else File.createTempFile("phone-recovery-", ".tmp", cache)
                val block = StagedBlock(id, file)
                staged[id] = block
                blocks.add(block)
                file?.writeBytes(bytes)
            }
            val verify = { cloudCheck(checkPoint(point, localEpoch) == epoch, CloudIssue.CHANGED) }
            verify()
            return read(blocks, clips, verify)
        } finally { staged.values.forEach { it.file?.delete() } }
    }

    fun <T> restoreText(cache: File, point: PhonePoint, localEpoch: () -> String, restore: (InputStream) -> T) =
        staged(cache, point, localEpoch, false) { blocks, _, _ ->
            val inputs = blocks.asSequence().map { block ->
                active()
                ByteArrayInputStream(openStaged("text", block))
            }.iterator()
            SequenceInputStream(object : java.util.Enumeration<InputStream> {
                override fun hasMoreElements() = inputs.hasNext()
                override fun nextElement(): InputStream = inputs.next()
            }).use(restore)
        }

    fun checkAudioBlock(id: String, encrypted: ByteArray) {
        val samples = loadBlock("pcm", id, encrypted)
        try { cloudCheck(samples.isNotEmpty() && samples.size % 2 == 0) }
        finally { samples.fill(0) }
    }

    private fun inspectText(cache: File, point: PhonePoint, localEpoch: () -> String) =
        restoreText(cache, point, localEpoch) { text ->
            readCloudPhoneArchive({ text }, cache, active, publish = { it() }, insert = { true })
        }.imported

    // A missing WAV block must not prevent recovery of independently
    // authenticated text or another complete day. Network failures and
    // index/authorization changes, however, invalidate the entire selection.
    fun inspectArchive(
        cache: File, point: PhonePoint, localEpoch: () -> String, zone: ZoneId = ZoneId.systemDefault(),
    ): ArchiveInspection {
        check(directory != null && !directory.writer && directory.expected != null)
        val epoch = checkPoint(point, localEpoch)
        val days = days(point, checkedManifest(point, epoch).getJSONArray("clips"), zone)
        fun <T> verified(read: () -> T): T? = try { read() }
        catch (e: CloudFailure) {
            if (e.issue != CloudIssue.INVALID && e.issue != CloudIssue.MISSING) throw e
            null
        } catch (_: InvalidPhoneArchive) { null }
        catch (_: java.util.zip.ZipException) { null }
        val records = verified { inspectText(cache, point, localEpoch) }
        val verifiedIds = mutableMapOf<String, Boolean>()
        val complete = days.filter { day ->
            day.ids.all { id ->
                active()
                verifiedIds.getOrPut(id) { verified { checkAudioBlock(id, readBlock("pcm", id).bytes) } != null }
            }
        }
        active()
        cloudCheck(checkPoint(point, localEpoch) == epoch, CloudIssue.CHANGED)
        return ArchiveInspection(point, records, complete, days.size - complete.size)
    }

    // Use the restore reader without a vault writer. Check audio one encrypted
    // block at a time; never stage a ZIP or write plaintext to a destination.
    fun inspectRecovery(cache: File, point: PhonePoint, localEpoch: () -> String): PhoneInspection {
        val epoch = checkPoint(point, localEpoch)
        val records = inspectText(cache, point, localEpoch)
        val clips = checkedManifest(point, epoch).getJSONArray("clips")
        val checked = hashSetOf<String>()
        repeat(clips.length()) { i ->
            active()
            val row = clips.getJSONObject(i)
            clipTime.format(Instant.ofEpochMilli(row.getLong("start")))
            val id = row.getString("id")
            val name = blockName("pcm", id)
            if (checked.add(id) && (storage as? PhoneDocumentStorage)?.checkedAudio(name) != true) {
                checkAudioBlock(id, readBlock("pcm", id).bytes)
            }
        }
        active()
        cloudCheck(checkPoint(point, localEpoch) == epoch, CloudIssue.CHANGED)
        return PhoneInspection(point, records, days(point, clips, ZoneId.systemDefault()))
    }

    fun exportAudio(
        cache: File, point: PhonePoint, localEpoch: () -> String, day: PhoneAudioDay? = null, open: () -> OutputStream,
    ) {
        staged(cache, point, localEpoch, true, day) { blocks, clips, verify ->
            ZipOutputStream(open().buffered()).use { zip ->
                blocks.forEachIndexed { i, block ->
                    active()
                    val time = clips.getJSONObject(i).getLong("start")
                    val bytes = openStaged("pcm", block)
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
