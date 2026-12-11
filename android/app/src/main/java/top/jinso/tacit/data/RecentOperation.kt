package top.jinso.tacit.data

import org.json.JSONObject
import java.util.UUID

internal const val RECENT_OPERATION_RETENTION = 7 * 86_400_000L
internal const val RECENT_OPERATION_LIMIT = 5_000

internal fun recentOperationCutoff(now: Long) = now - RECENT_OPERATION_RETENTION

internal fun recentOperationGap(now: Long, vararg gaps: Long?) =
    gaps.filterNotNull().maxOrNull()?.takeIf { it > recentOperationCutoff(now) }

internal inline fun boundRecentOperationRows(
    limit: Int, newestAtOffset: (Int) -> Long?, dropFromOffset: (Int) -> Unit,
): Long? {
    val newestDiscarded = newestAtOffset(limit) ?: return null
    dropFromOffset(limit)
    return newestDiscarded
}

internal enum class RecentOperationKind(val wire: String, val attribute: String) {
    RECORDING("audio.recording.state", "recording_state"),
    READ_FAILURE("audio.recording.read_failure", "error_code"),
    SYNC("sync.result", "sync_result"),
    BUTTON("ui.button", "button_id");
}

internal sealed interface RecentObservation {
    val kind: RecentOperationKind
    val wire: String
    val outcome: String get() = "succeeded"

    companion object {
        fun read(kind: String, value: String): RecentObservation = when (kind) {
            RecentOperationKind.RECORDING.wire -> RecordingObservation.entries.single { it.wire == value }
            RecentOperationKind.READ_FAILURE.wire -> MicrophoneFailure.entries.single { it.wire == value }
            RecentOperationKind.SYNC.wire -> SyncObservation.entries.single { it.wire == value }
            RecentOperationKind.BUTTON.wire -> DiagnosticButton.entries.single { it.wire == value }
            else -> error("Unknown recent operation")
        }
    }
}

internal enum class RecordingObservation(override val wire: String) : RecentObservation {
    STARTED("started"), STOPPED("stopped"), SYSTEM_MUTED("system_muted"), RESUMED("resumed");
    override val kind get() = RecentOperationKind.RECORDING
}

internal enum class MicrophoneFailure(override val wire: String) : RecentObservation {
    READ_FAILED("read_failed"), DEVICE_LOST("device_lost"), PERMISSION("permission"), UNKNOWN("unknown");
    override val kind get() = RecentOperationKind.READ_FAILURE
    override val outcome get() = "failed"
}

internal enum class SyncObservation(override val wire: String, override val outcome: String) : RecentObservation {
    SUCCEEDED("succeeded", "succeeded"), WAITING("waiting", "unknown"), SKIPPED("skipped", "cancelled"),
    REVOKED("revoked", "cancelled"), FAILED("failed", "failed");
    override val kind get() = RecentOperationKind.SYNC
}

internal enum class DiagnosticButton(override val wire: String) : RecentObservation {
    CAPTURE_PAUSE("capture.pause"), CAPTURE_RESUME("capture.resume"), SUMMARY_RUN("summary.run"),
    RECENT_DELETE_OPEN("recent_delete.open"), RECENT_DELETE_CONFIRM("recent_delete.confirm"),
    SEGMENT_REWRITE_OPEN("segment.rewrite.open"), SEGMENT_REWRITE_CONFIRM("segment.rewrite.confirm"),
    SEGMENT_DELETE_OPEN("segment.delete.open"), SEGMENT_DELETE_CONFIRM("segment.delete.confirm"),
    RETRY("retry"), DEVICE_PAIR("device.pair"), DEVICE_DISCONNECT("device.disconnect"), MODEL_TEST("model.test"),
    UPDATE_CHECK("update.check"), REPORT_OPEN("report.open"), REPORT_GITHUB("report.github"), REPORT_COPY("report.copy");
    override val kind get() = RecentOperationKind.BUTTON
    val isReport get() = wire.startsWith("report.")
}

internal data class RecentOperation(
    val at: Long,
    val observation: RecentObservation,
    val id: String = UUID.randomUUID().toString().replace("-", ""),
) {
    fun wire() = JSONObject().put("operation", observation.kind.wire).put("trace_key", id)
        .put("seq", 1).put("at_ms", at).put("phase", "result").put("outcome", observation.outcome)
        .put("attrs", JSONObject().put(observation.kind.attribute, observation.wire))
}

internal data class RecentOperationsSnapshot(
    val now: Long, val events: List<RecentOperation>, val gapAt: Long?,
) {
    val from get() = recentOperationCutoff(now)
    val incomplete get() = recentOperationGap(now, gapAt) != null
}

/** All state transitions are explicit; read errors are observations within the running session. */
internal class RecordingObservations(private val record: (RecentObservation) -> Unit) {
    private var state = RecordingObservation.STOPPED

    @Synchronized fun transition(next: RecordingObservation) {
        val valid = when (next) {
            RecordingObservation.STARTED -> state == RecordingObservation.STOPPED
            RecordingObservation.STOPPED -> state != RecordingObservation.STOPPED
            RecordingObservation.SYSTEM_MUTED -> state == RecordingObservation.STARTED || state == RecordingObservation.RESUMED
            RecordingObservation.RESUMED -> state == RecordingObservation.SYSTEM_MUTED
        }
        if (!valid) return
        state = next
        record(next)
    }

    @Synchronized fun readFailed(failure: MicrophoneFailure, requested: Boolean) {
        if (requested && state != RecordingObservation.STOPPED) record(failure)
    }

    @Synchronized fun silenced(muted: Boolean) =
        transition(if (muted) RecordingObservation.SYSTEM_MUTED else RecordingObservation.RESUMED)

    @Synchronized fun started(muted: Boolean) {
        transition(RecordingObservation.STARTED)
        silenced(muted)
    }
}
