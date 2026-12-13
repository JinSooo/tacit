package top.jinso.tacit.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.util.Locale
import top.jinso.tacit.audio.SegmentSpan

// Test builds only. The transport supplies verified positions, never rendered row offsets.
internal data class Point(val root: String, val revision: String, val line: Int)
internal data class Utterance(val id: Point, val speaker: String, val text: String, val span: SegmentSpan)
internal data class PreviewRequest(
    val op: String, val scope: String, val date: String, val segment: String, val start: String,
    val members: List<String>, val first: Point, val last: Point,
)
internal data class Commit(val request: PreviewRequest, val planMac: String, val cut: List<Long>, val v: Int = 1)
internal data class CopyTarget(val target: String, val role: String, val name: String) {
    fun matches(other: CopyTarget) = target == other.target && role == other.role
}
internal data class Delivery(val device: CopyTarget, val phase: String, val error: String? = null) {
    val label get() = when (error) {
        "upgrade_required" -> "需要升级"
        "storage", "key_unavailable" -> "清理失败"
        "busy", null -> when (phase) {
            "cleaned" -> "已清理"
            "pending", "blocked", "switched" -> "等待连接"
            else -> "待核对"
        }
        else -> "待核对"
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
    var failure by mutableStateOf("")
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
            fail("待核对")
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

    fun fail(reason: String) {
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
        } else fail(if (code == 429) "已达到删除上限，请稍后再试" else "无法确认删除结果")
    }

    fun reload(fresh: PhonePreview) {
        val old = plan ?: return
        if (phase != Phase.LOADING || old.commit.request.op == fresh.commit.request.op) return
        if (fresh.commit.request.scope != "own") return fail("请在有管理权限的电脑上删除")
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

@Composable private fun PairRow(name: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(name, Modifier.weight(1f), color = tacitColors.ink)
        Text(value, color = if (value == "清理失败") tacitColors.attention else tacitColors.muted)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable internal fun SegmentDeleteSheet(host: SegmentDeleteHost, close: (() -> Unit)? = null) {
    val colors = tacitColors
    val type = MaterialTheme.typography
    Column(Modifier.fillMaxWidth().testTag("cut-sheet").background(colors.paper, MaterialTheme.shapes.large)
        .verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        when {
            !host.own -> Text("请在有管理权限的电脑上删除", color = colors.ink)
            !host.paired || !host.online -> Text("等待连接", color = colors.muted)
            host.phase == SegmentDeleteHost.Phase.SELECT -> {
                Text(if (host.first == null) "转写原文" else "选择最后一句", style = type.titleLarge, color = colors.ink)
                for (line in host.lines) {
                    Text(line.text, Modifier.fillMaxWidth().background(
                        if (line == host.first) colors.accentContainer else Color.Transparent)
                        .combinedClickable(onLongClick = { host.begin(line) }, onClick = { host.end(line) })
                        .padding(12.dp), color = colors.readingBody)
                }
            }
            host.phase == SegmentDeleteHost.Phase.LOADING -> Text("正在重新读取原文…", color = colors.muted)
            host.phase == SegmentDeleteHost.Phase.FAILED -> Text(host.failure, color = colors.attention)
            host.phase == SegmentDeleteHost.Phase.RECEIPT -> {
                Text("已从后台撤下", style = type.titleLarge, color = colors.ink)
                host.receipt.forEach { PairRow(it.device.name, it.label) }
                Text("离线设备上可能仍能看到这些话。", color = colors.muted)
                Text("无法撤回", Modifier.padding(top = 12.dp), color = colors.ink, fontWeight = FontWeight.Medium)
                Text("已解除配对的设备、导出文件、独立备份和已分享内容", color = colors.muted)
            }
            else -> host.plan?.let { plan ->
                Text(if (host.changes != null) "预览已更新，请重新确认" else "核对要删除的原文",
                    style = type.titleLarge, color = colors.ink)
                PairRow(plan.recorder.name, plan.interval)
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (line in plan.context) {
                        val hit = line.id in plan.removed
                        Row(Modifier.fillMaxWidth().background(if (hit) colors.accentContainer else Color.Transparent,
                            MaterialTheme.shapes.small).padding(8.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(line.speaker, Modifier.width(44.dp), color = colors.muted, style = type.bodySmall)
                            Text(line.text, Modifier.weight(1f), style = readingTextStyle, color = if (hit) colors.ink else colors.muted)
                            if (hit && plan.hits.any { it.speaker != line.speaker && line.span.intersects(it.span) })
                                Text("重叠发言", color = colors.muted, style = type.bodySmall)
                            if (line.id in host.changes.orEmpty()) Text("已变化", color = colors.accent, style = type.bodySmall)
                        }
                    }
                }
                for ((role, name) in listOf("viewer" to "仅有缓存", "backup" to "备份")) {
                    val names = plan.copies.filter { it.role == role }.joinToString("、") { it.name }
                    if (names.isNotEmpty()) PairRow(name, names)
                }
                if (plan.expired) PairRow("原声已清理", plan.recorder.name)
                val review = plan.review + plan.copies.filter { it.role == "unverified" }.map { it.name }
                if (review.isNotEmpty()) PairRow("待核对", review.distinct().joinToString("、"))
                Text("这些话和对应录音将永久删除，后面的话仍在原时间。", color = colors.readingBody)
                if (!plan.canConfirm) Text(if (plan.ready) "待核对" else "等待连接", color = colors.muted)
                val idle = host.phase == SegmentDeleteHost.Phase.PREVIEW
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(enabled = idle, onClick = host::cancel) { Text("取消", color = if (idle) colors.ink else colors.muted) }
                    TextButton(enabled = idle && plan.canConfirm, onClick = { host.confirm(plan.commit) }) {
                        val label = when (host.phase) {
                            SegmentDeleteHost.Phase.CONFIRMING -> "正在确认…"
                            SegmentDeleteHost.Phase.CANCELLING -> "正在取消…"
                            else -> "永久删除这 ${plan.removed.size} 句"
                        }
                        Text(label, color = if (idle && plan.canConfirm) colors.attention else colors.muted)
                    }
                }
            }
        }
        if (close != null) TextButton(onClick = close, modifier = Modifier.align(Alignment.End)) {
            Text("关闭", color = colors.ink)
        }
    }
}
