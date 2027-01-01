package top.jinso.tacit.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.util.Locale
import top.jinso.tacit.R
import top.jinso.tacit.audio.SegmentSpan
import top.jinso.tacit.i18n.UiStrings

// The transport supplies verified positions, never rendered row offsets.
internal data class Point(val root: String, val revision: String, val line: Int)
internal data class Utterance(val id: Point, val speaker: String, val text: String, val span: SegmentSpan)
internal data class PreviewRequest(
    val op: String, val scope: String, val date: String, val segment: String, val start: String,
    val members: List<String>, val first: Point, val last: Point,
)
internal data class Commit(val request: PreviewRequest, val planMac: String, val cut: List<Long>, val v: Int = 1)
internal data class CopyTarget(val target: String, val role: String, val name: String) {
    fun matches(other: CopyTarget) = target == other.target && role == other.role
    fun displayName(strings: UiStrings) = name.ifBlank { strings.text(R.string.segment_delete_other_device) }
}
internal data class Delivery(val device: CopyTarget, val phase: String, val error: String? = null) {
    @get:StringRes val label get() = when (error) {
        "upgrade_required" -> R.string.segment_delete_upgrade
        "storage", "key_unavailable" -> R.string.segment_delete_failed
        "busy", null -> when (phase) {
            "cleaned" -> R.string.segment_delete_cleaned
            "pending", "blocked", "switched" -> R.string.segment_delete_waiting
            else -> R.string.segment_delete_review
        }
        else -> R.string.segment_delete_review
    }
}

internal data class PhonePreview(
    val commit: Commit, val recorder: CopyTarget, val lines: List<Utterance>, val removed: Set<Point>,
    val copies: List<CopyTarget>, val expired: Boolean, val review: List<String>, val ready: Boolean,
) {
    val devices get() = listOf(recorder) + copies
    val hits get() = lines.filter { it.id in removed }
    val canConfirm get() = ready && commit.request.scope == "own" &&
        commit.request.first in removed && commit.request.last in removed &&
        hits.map { it.id }.toSet() == removed && hits.size == removed.size

    val context get(): List<Utterance> {
        val indices = lines.indices.filter { lines[it].id in removed }
            .flatMap { listOf(it - 1, it, it + 1) }.toSet()
        return lines.filterIndexed { index, _ -> index in indices }
    }

    val interval get() = commit.cut.joinToString(" – ") {
        val tenths = it / 100_000 + if (it % 100_000 >= 50_000) 1 else 0
        String.format(Locale.ROOT, "%02d:%02d.%d", tenths / 600, tenths / 10 % 60, tenths % 10)
    }
}

internal sealed interface CutAction {
    data class Confirm(val body: Commit) : CutAction
    data class Cancel(val op: String) : CutAction
    data class Status(val op: String) : CutAction
    data object Reread : CutAction
}

internal class SegmentDeleteHost(
    original: List<Utterance>, val own: Boolean, val online: Boolean, val paired: Boolean,
    private val preview: (Point, Point) -> PhonePreview?,
    private val send: (CutAction) -> Unit,
) {
    enum class Phase { SELECT, PREVIEW, CONFIRMING, CANCELLING, LOADING, CLOSED, FAILED, RECEIPT }
    var phase by mutableStateOf(Phase.SELECT)
        private set
    var first by mutableStateOf<Utterance?>(null)
        private set
    var lines by mutableStateOf(original)
        private set
    var plan by mutableStateOf<PhonePreview?>(null)
        private set
    var changes by mutableStateOf<Set<Point>?>(null)
        private set
    private var receiptOp: String? = null
    var receipt by mutableStateOf(emptyList<Delivery>())
        private set
    var failure by mutableStateOf<Int?>(null)
        private set

    fun begin(line: Utterance) {
        if (phase == Phase.SELECT && own && online && paired && line in lines) first = line
    }

    fun end(line: Utterance) {
        val start = first ?: return
        if (phase != Phase.SELECT || lines.indexOf(line) < lines.indexOf(start)) return
        val result = preview(start.id, line.id)
        if (result == null || result.commit.request.first != start.id || result.commit.request.last != line.id ||
            result.commit.request.scope != "own") {
            fail(R.string.segment_delete_review)
            return
        }
        plan = result
        first = null
        lines = emptyList()
        phase = Phase.PREVIEW
    }

    fun confirm(displayed: Commit) {
        val current = plan ?: return
        if (phase != Phase.PREVIEW || !current.canConfirm || current.commit != displayed) return
        phase = Phase.CONFIRMING
        send(CutAction.Confirm(displayed))
    }

    fun cancel() {
        if (phase != Phase.PREVIEW) return
        phase = Phase.CANCELLING
        send(CutAction.Cancel(requireNotNull(plan).commit.request.op))
    }

    fun resumeAfterTimeout() {
        if (phase == Phase.CONFIRMING || phase == Phase.CANCELLING) phase = Phase.PREVIEW
    }

    fun timeout() {
        if (phase == Phase.CONFIRMING || phase == Phase.CANCELLING)
            send(CutAction.Status(requireNotNull(plan).commit.request.op))
    }

    fun show(result: PhonePreview) {
        if (phase != Phase.SELECT) return
        plan = result
        lines = emptyList()
        phase = Phase.PREVIEW
    }

    fun fail(@StringRes reason: Int) {
        first = null
        lines = emptyList()
        plan = null
        failure = reason
        phase = Phase.FAILED
    }

    fun reject(op: String, code: Int) {
        if (phase != Phase.CONFIRMING || plan?.commit?.request?.op != op) return
        if (code == 409) {
            phase = Phase.LOADING
            send(CutAction.Reread)
        } else fail(if (code == 429) R.string.segment_delete_limit else R.string.segment_delete_unknown)
    }

    fun reload(fresh: PhonePreview) {
        val old = plan ?: return
        if (phase != Phase.LOADING || old.commit.request.op == fresh.commit.request.op) return
        if (fresh.commit.request.scope != "own") return fail(R.string.segment_delete_manage)
        // A revision covers the entire transcript. Only mark visible changes on each line.
        val previous = old.hits.associateBy { it.id.root to it.id.line }
        changes = fresh.hits.filter { row ->
            val before = previous[row.id.root to row.id.line]
            before == null || before.copy(id = row.id) != row
        }.map { it.id }.toSet()
        plan = fresh
        phase = Phase.PREVIEW
    }

    fun status(op: String, state: String, ready: Boolean = false, delivery: List<Delivery> = emptyList()) {
        if (phase == Phase.RECEIPT && op == receiptOp && state == "committed") {
            receipt = receipt.map { old ->
                if (old.phase == "cleaned" || old.device.role == "unverified") old else delivery.singleOrNull { it.device.matches(old.device) } ?: old
            }
            return
        }
        val current = plan ?: return
        if (op != current.commit.request.op) return
        when (state) {
            "committed" -> {
                receiptOp = op
                receipt = current.devices.map { device ->
                    delivery.singleOrNull { it.device.matches(device) && device.role != "unverified" } ?: Delivery(device, "unknown")
                }
                plan = null
                phase = Phase.RECEIPT
            }
            "expired", "cancelled" -> {
                plan = null
                phase = Phase.CLOSED
            }
            "preview" -> {
                if (phase == Phase.PREVIEW) plan = current.copy(ready = ready)
            }
        }
    }
}

@Composable private fun PairRow(name: String, value: String, failed: Boolean = false) {
    FlowRow(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(name, color = tacitColors.ink)
        Text(value, color = if (failed) tacitColors.attention else tacitColors.muted)
    }
}

@Composable private fun PreviewLine(line: Utterance, hit: Boolean, overlaps: Boolean, changed: Boolean) {
    val colors = tacitColors
    val strings = uiStrings()
    val caption = MaterialTheme.typography.bodySmall
    val marked = strings.text(R.string.segment_delete_marked)
    Column(Modifier.fillMaxWidth().background(if (hit) colors.accentContainer else Color.Transparent,
        MaterialTheme.shapes.small).semantics(mergeDescendants = true) {
            if (hit) stateDescription = marked
        }.padding(8.dp)) {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            TranscriptSpeaker(line.speaker)
            if (overlaps) Text(strings.text(R.string.segment_delete_overlap), color = colors.muted, style = caption)
            if (changed) Text(strings.text(R.string.segment_delete_changed), color = colors.accent, style = caption)
        }
        Text(line.text, style = readingTextStyle, color = if (hit) colors.ink else colors.muted)
    }
}

@Composable private fun PreviewActions(host: SegmentDeleteHost, plan: PhonePreview) {
    val strings = uiStrings()
    val colors = tacitColors
    val idle = host.phase == SegmentDeleteHost.Phase.PREVIEW
    val canConfirm = plan.canConfirm
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!canConfirm) Text(strings.text(if (plan.ready) R.string.segment_delete_review else R.string.segment_delete_waiting),
            color = colors.muted)
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
            TextButton(enabled = idle, onClick = host::cancel) {
                Text(strings.text(R.string.cancel), color = if (idle) colors.ink else colors.muted)
            }
            TextButton(enabled = idle && canConfirm, onClick = { host.confirm(plan.commit) }) {
                val label = when (host.phase) {
                    SegmentDeleteHost.Phase.CONFIRMING -> strings.text(R.string.segment_delete_confirming)
                    SegmentDeleteHost.Phase.CANCELLING -> strings.text(R.string.segment_delete_cancelling)
                    else -> strings.quantity(R.plurals.segment_delete_confirm, plan.removed.size, plan.removed.size)
                }
                Text(label, Modifier.width(IntrinsicSize.Max), textAlign = TextAlign.Center,
                    color = if (idle && canConfirm) colors.attention else colors.muted)
            }
        }
    }
}

@Composable internal fun SegmentDeleteSheet(host: SegmentDeleteHost, inset: Dp, close: (() -> Unit)? = null) {
    val strings = uiStrings()
    val colors = tacitColors
    val type = MaterialTheme.typography
    val plan = host.plan
    // Keep position while the same request is pending, but review a new preview or receipt from the top.
    val scroll = key(plan?.commit?.request?.op) { rememberLazyListState() }
    LazyColumn(Modifier.fillMaxWidth().testTag("cut-sheet"), state = scroll,
        contentPadding = PaddingValues(horizontal = inset, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        when {
            !host.own -> item { Text(strings.text(R.string.segment_delete_manage), color = colors.ink) }
            !host.paired || !host.online -> item { Text(strings.text(R.string.segment_delete_waiting), color = colors.muted) }
            host.phase == SegmentDeleteHost.Phase.SELECT -> {
                item {
                    Text(strings.text(if (host.first == null) R.string.conversation_original_title else R.string.segment_delete_select_end),
                        Modifier.semantics { heading() }, style = type.titleLarge, color = colors.ink)
                }
                items(host.lines) { line ->
                    ConversationOriginalLine(AnnotatedString(line.text), Modifier.fillMaxWidth().background(
                        if (line == host.first) colors.accentContainer else Color.Transparent).padding(12.dp),
                        onCutStart = { host.begin(line) }, onCutEnd = if (host.first == null) null else ({ host.end(line) }))
                }
            }
            host.phase == SegmentDeleteHost.Phase.LOADING -> item {
                Text(strings.text(R.string.segment_delete_rereading), color = colors.muted)
            }
            host.phase == SegmentDeleteHost.Phase.FAILED -> item {
                Text(strings.text(checkNotNull(host.failure)), color = colors.attention)
            }
            host.phase == SegmentDeleteHost.Phase.RECEIPT -> {
                item {
                    Text(strings.text(R.string.segment_delete_withdrawn), Modifier.semantics { heading() },
                        style = type.titleLarge, color = colors.ink)
                }
                items(host.receipt) { delivery ->
                    PairRow(delivery.device.displayName(strings), strings.text(delivery.label),
                        failed = delivery.label == R.string.segment_delete_failed)
                }
                item { Text(strings.text(R.string.segment_delete_offline), color = colors.muted) }
                item {
                    Text(strings.text(R.string.segment_delete_exclusions), color = colors.ink, fontWeight = FontWeight.Medium)
                    Text(strings.text(R.string.segment_delete_excluded_copies), color = colors.muted)
                }
            }
            plan != null -> {
                item {
                    Text(strings.text(if (host.changes != null) R.string.segment_delete_updated else R.string.segment_delete_check),
                        Modifier.semantics { heading() }, style = type.titleLarge, color = colors.ink)
                }
                item { PairRow(plan.recorder.displayName(strings), plan.interval) }
                val hits = plan.hits
                items(plan.context) { line ->
                    val hit = line.id in plan.removed
                    PreviewLine(line, hit, overlaps = hit && hits.any { it.speaker != line.speaker && line.span.intersects(it.span) },
                        changed = line.id in host.changes.orEmpty())
                }
                for ((role, label) in listOf("viewer" to R.string.segment_delete_cache, "backup" to R.string.segment_delete_backup)) {
                    val names = plan.copies.filter { it.role == role }.joinToString("\n") { it.displayName(strings) }
                    if (names.isNotEmpty()) item { PairRow(strings.text(label), names) }
                }
                if (plan.expired) item { PairRow(strings.text(R.string.segment_delete_expired), plan.recorder.displayName(strings)) }
                val review = plan.review + plan.copies.filter { it.role == "unverified" }.map { it.displayName(strings) }
                if (review.isNotEmpty()) item { PairRow(strings.text(R.string.segment_delete_retained), review.distinct().joinToString("\n")) }
                item { Text(strings.text(R.string.segment_delete_permanent), color = colors.readingBody) }
                item { Text(strings.text(R.string.segment_delete_warning), color = colors.muted) }
                item { PreviewActions(host, plan) }
            }
        }
        if (close != null) item {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                TextButton(onClick = close) { Text(strings.text(R.string.close), color = colors.ink) }
            }
        }
    }
}
