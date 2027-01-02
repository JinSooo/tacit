package top.jinso.tacit.backup

import java.io.OutputStream
import java.util.Base64
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.sync.MacUnavailable

internal val DriveTarget.archiveFolder get() = "Phone-" + slot.take(8) + ".archive"

internal class ArchiveGrant(val drive: DrivePlan, val plan: DriveArchivePlan, val session: String?)

// An archive is an additional grant within one enrollment. A daily receipt,
// a successful sync, and even a readable directory cannot turn it on.
internal enum class ArchiveState { STOPPED, WAITING, WRITTEN, ACCESS, FULL, AUDIO, CHANGED, DAMAGED, LOCAL }

internal data class DriveArchivePlan(
    val state: ArchiveState = ArchiveState.STOPPED,
    val attempted: Long = 0, val last: Long = 0,
    val epoch: String? = null, val digest: String? = null, val points: Int = 0,
    val carried: Int? = null, val audit: ArchiveAudit? = null,
) {
    val enabled get() = state != ArchiveState.STOPPED && state != ArchiveState.ACCESS
    val readable get() = enabled && digest != null && last > 0 && points > 0
    override fun toString() = "DriveArchivePlan($state)"

    fun due(now: Long): Boolean {
        if (!enabled) return false
        val interval = when (state) {
            ArchiveState.WRITTEN -> TimeUnit.DAYS.toMillis(1)
            ArchiveState.WAITING -> TimeUnit.MINUTES.toMillis(5)
            else -> TimeUnit.HOURS.toMillis(1)
        }
        return attempted == 0L || now < attempted || now - attempted >= interval
    }

    // Retain the last authenticated head, even across a stop and re-enable.
    // A rolled-back or missing directory must not be mistaken for a first run.
    fun request(now: Long = 0) = copy(state = ArchiveState.WAITING, attempted = now,
        audit = if (now == 0L && audit?.damaged != null) audit.copy(retry = true) else audit)

    fun failed(error: Exception, now: Long) = copy(attempted = now, state = when (error) {
        is MacUnavailable -> ArchiveState.WAITING
        is DriveFailure -> when (error.state) {
            DriveState.RECONFIRM -> ArchiveState.ACCESS
            DriveState.WAITING, DriveState.FOLDER -> ArchiveState.WAITING
            DriveState.FULL -> ArchiveState.FULL
            else -> ArchiveState.CHANGED
        }
        is PhoneArchiveChanged -> ArchiveState.CHANGED
        is CloudFailure -> when (error.issue) {
            CloudIssue.ACCESS, CloudIssue.UNSUPPORTED -> ArchiveState.ACCESS
            CloudIssue.OFFLINE, CloudIssue.LIMITED -> ArchiveState.WAITING
            CloudIssue.FULL -> ArchiveState.FULL
            CloudIssue.CHANGED -> ArchiveState.CHANGED
            CloudIssue.INVALID, CloudIssue.MISSING -> ArchiveState.DAMAGED
            CloudIssue.AUDIO_CLEANUP -> ArchiveState.AUDIO
            else -> ArchiveState.LOCAL
        }
        else -> ArchiveState.LOCAL
    })

    fun writer() = ArchiveIndex(digest, writer = true, audit = audit)

    fun published(at: Long, currentEpoch: String, catalog: PhoneLineCatalog, retained: Int? = null,
                  audit: ArchiveAudit? = null) =
        DriveArchivePlan(ArchiveState.WRITTEN, at, at, currentEpoch, catalog.digest, catalog.points.size, retained ?: carried, audit)

    fun json() = JSONObject().put("state", state.name).put("attempted", attempted).put("last", last)
        .put("epoch", epoch).put("digest", digest).put("points", points).put("carried", carried).put("audit", audit?.json())

    companion object {
        fun read(data: JSONObject) = DriveArchivePlan(
            ArchiveState.valueOf(data.getString("state")), data.getLong("attempted"), data.getLong("last"),
            data.opt("epoch") as? String, data.opt("digest") as? String, data.getInt("points"),
            if (data.has("carried")) data.getInt("carried") else null,
            data.optJSONObject("audit")?.let(ArchiveAudit::read),
        ).also {
            check(it.carried == null || it.carried >= 0)
            check(it.digest == null && it.epoch == null && it.last == 0L && it.points == 0 ||
                it.digest?.matches(Regex("[a-f0-9]{64}")) == true && !it.epoch.isNullOrBlank() && it.last > 0 && it.points > 0)
            check(it.state != ArchiveState.WRITTEN || it.readable)
        }
    }
}

// Directory selection is pinned for the entire recovery, including while
// Android's document picker is in front. No credentials or URIs are persisted.
internal class ArchiveSelection(val digest: String, val epoch: String, val revision: Long, val points: List<PhonePoint>) {
    fun accepts(previous: Long, tag: String) = revision > previous || revision == previous && digest == tag
}

private val emptyHistory = Base64.getUrlEncoder().encodeToString(sha256(ByteArray(0)))

// Vault emits owner.record-withdrawals.privacy-changes. On another phone
// there may be no record ID for a PCM block. Never guess that a local
// deletion was unrelated. A private edit or exclusion must be accounted for
// by the authenticated source snapshot too, including after a text restore.
internal fun archiveAllowsHistory(published: String, local: String): Boolean {
    val origin = published.split('.')
    val here = local.split('.')
    if (origin.size != 3 || here.size != 3 || origin.any(String::isBlank) || here.any(String::isBlank)) return false
    if (origin[0] == here[0]) return published == local
    return here[1] == emptyHistory && (here[2] == emptyHistory || here[2] == origin[2])
}

internal class ArchiveInspection(
    val point: PhonePoint, val records: Int?, val days: List<PhoneAudioDay>, val incomplete: Int,
)

// A null pin means "never published" to the original writer, or "discover
// this directory" to a new reader. Readers cannot publish, repair or revoke.
internal class ArchiveIndex(val expected: String? = null, val writer: Boolean = false, var audit: ArchiveAudit? = null) {
    var observed: String? = null
        private set
    var revision: Long = 0
        private set

    fun observedRevision(value: Long) {
        cloudCheck(value in 1 until Long.MAX_VALUE)
        revision = value
    }

    fun check(digest: String?, pending: Boolean) {
        if (writer) {
            cloudCheck(digest == expected || pending, CloudIssue.CHANGED)
        } else {
            cloudCheck(!pending && (expected == null || digest == expected) &&
                (observed == null || digest == observed), CloudIssue.CHANGED)
        }
        observed = digest
    }
}

/** The same point writer as an independent account, but with a separate
 * authority, an immutable object store and no cleanup permission. */
internal fun PhoneBackup.publishArchive(
    plan: DriveArchivePlan, epoch: String,
    text: (OutputStream, (JSONObject) -> Unit) -> Unit,
    recordings: () -> PhoneRecordings,
    previous: (String) -> SealedPhoneLines?, eligible: (String, String) -> Boolean,
    verify: () -> Unit, stage: (List<SealedPhoneLines>) -> Unit,
    now: Long = System.currentTimeMillis(),
    commit: (PhoneLineCatalog, String, Int?) -> Unit,
): PhonePoint {
    cloudCheck(plan.enabled, CloudIssue.ACCESS)
    // Opening the recorder can fail. Always allow save() to revoke an old
    // deletion generation before attempting to open it.
    val audio by lazy(recordings)
    val selected by lazy { audio.clips.mapNotNullTo(hashSetOf()) { it.source?.id } }
    val retained = mutableListOf<PhoneClip>()
    val rotate = plan.epoch != null && plan.epoch != epoch
    return save(PhoneScope.All, epoch, archive = { out ->
        text(out) observe@{ record ->
            audio.observe(record)
            if (!rotate) return@observe
            val receipt = previous(record.getString("id")) ?: return@observe
            val access = try {
                PhoneLineAccess(record, checkNotNull(plan.epoch), checkNotNull(plan.digest),
                    receipt, fromArchive = true)
            } catch (_: CloudFailure) { return@observe }
            catch (_: org.json.JSONException) { return@observe }
            val prior = retainArchiveClip(access) { clip, root ->
                clip !in selected && eligible(clip, root)
            } ?: return@observe
            if (selected.add(checkNotNull(prior.source).id)) retained += prior
        }
    }, recordings = { audio.clips + retained }, verify = verify, now = now, verifyAudio = {
        audio.verify()
        verify()
    }, stageLines = stage, commit = { _, receipt ->
        audio.commit {
            verify()
            commit(checkNotNull(lineCatalog), receipt, if (rotate) retained.size else null)
        }
    })
}
